import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import net from "node:net";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { handleLostConnections, pool as applicationPool } from "./db";

const PASSWORD = "stand-in-database-password";

function message(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const cstring = (value: string) => Buffer.from(`${value}\0`);
const AUTHENTICATION_OK = message("R", Buffer.alloc(4));
const READY_FOR_QUERY = message("Z", Buffer.from("I"));
/** What PostgreSQL sends a connection before closing it when it shuts down or a backend is terminated. */
const TERMINATING_CONNECTION = message("E", Buffer.concat([
  ...Object.entries({ S: "FATAL", V: "FATAL", C: "57P01", M: "terminating connection due to administrator command" })
    .map(([field, value]) => Buffer.concat([Buffer.from(field), cstring(value)])),
  Buffer.from([0]),
]));

/**
 * A stand-in for PostgreSQL, enough for node-postgres and Drizzle: it lets every connection in, answers
 * each simple query with an empty result, and ends its connections the way PostgreSQL does.
 */
async function startStandInPostgres() {
  const connections = new Set<net.Socket>();
  const queries: string[] = [];
  let heldQueries: RegExp | undefined;
  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => {});
    let pending = Buffer.alloc(0);
    let started = false;
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        // The startup message is the only one without a type byte.
        const lengthAt = started ? 1 : 0;
        if (pending.length < lengthAt + 4) return;
        const end = lengthAt + pending.readInt32BE(lengthAt);
        if (pending.length < end) return;
        const type = started ? String.fromCharCode(pending[0]!) : "";
        const body = pending.subarray(lengthAt + 4, end);
        pending = pending.subarray(end);
        if (!started) {
          started = true;
          socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
        } else if (type === "Q") {
          const text = body.toString("utf8", 0, body.length - 1);
          queries.push(text);
          if (!heldQueries?.test(text)) socket.write(Buffer.concat([message("C", cstring("SELECT 0")), READY_FOR_QUERY]));
        } else if (type === "X") {
          socket.end();
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `postgres://gateway:${PASSWORD}@127.0.0.1:${port}/gateway`,
    queries,
    get connectionCount() {
      return connections.size;
    },
    /** Leave queries matching `pattern` unanswered, as if they were still running. */
    holdQueries(pattern: RegExp) {
      heldQueries = pattern;
    },
    terminateConnections() {
      for (const socket of connections) socket.end(TERMINATING_CONNECTION);
    },
    async close() {
      for (const socket of connections) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
    await Bun.sleep(5);
  }
}

describe("lost database connections", () => {
  let postgres: Awaited<ReturnType<typeof startStandInPostgres>>;
  let pool: Pool;
  let consoleError: Mock<typeof console.error>;
  let logged: string[];

  beforeEach(async () => {
    postgres = await startStandInPostgres();
    pool = new Pool({ connectionString: postgres.url });
    handleLostConnections(pool);
    logged = [];
    consoleError = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  });

  afterEach(async () => {
    consoleError.mockRestore();
    await pool.end();
    await postgres.close();
  });

  test("the application's pool handles them", () => {
    expect(applicationPool.listenerCount("error")).toBe(1);
    expect(applicationPool.listenerCount("connect")).toBe(1);
  });

  test("an idle connection's loss is logged once, and the next query opens a new connection", async () => {
    await pool.query("SELECT 1");
    expect(pool.idleCount).toBe(1);

    postgres.terminateConnections();
    await until(() => pool.totalCount === 0);

    expect(logged).toEqual(["[db] Database connection lost: terminating connection due to administrator command (57P01)"]);
    await pool.query("SELECT 1");
    expect(postgres.connectionCount).toBe(1);
  });

  test("a transaction whose connection is lost between its queries fails, and the pool discards the connection", async () => {
    const db = drizzle(pool);
    const transaction = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      postgres.terminateConnections();
      await until(() => logged.length > 0);
      await tx.execute(sql`SELECT 2`);
    });

    await expect(transaction).rejects.toThrow();
    expect(logged).toEqual(["[db] Database connection lost: terminating connection due to administrator command (57P01)"]);
    expect(pool.totalCount).toBe(0);
    await db.execute(sql`SELECT 3`);
  });

  test("a transaction whose connection is lost during a query fails, and the pool discards the connection", async () => {
    postgres.holdQueries(/pg_sleep/);
    const db = drizzle(pool);
    const transaction = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_sleep(60)`);
    });
    await until(() => postgres.queries.includes("SELECT pg_sleep(60)"));

    postgres.terminateConnections();

    await expect(transaction).rejects.toThrow();
    // The query gets PostgreSQL's error; the connection closing after it is the one logged.
    expect(logged).toEqual(["[db] Database connection lost: Connection terminated unexpectedly"]);
    expect(pool.totalCount).toBe(0);
    await db.execute(sql`SELECT 1`);
  });

  test("the log never includes the client, which holds the database password", async () => {
    await pool.query("SELECT 1");
    postgres.terminateConnections();
    await until(() => logged.length > 0);

    expect(logged.join("\n")).not.toContain(PASSWORD);
  });
});
