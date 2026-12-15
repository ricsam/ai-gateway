import { Pool, type QueryResult, type QueryResultRow } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is not set");
}

/**
 * Keeps lost database connections from ending the process. PostgreSQL ends connections when it
 * restarts or recovers from a crash, and when they are terminated (pg_terminate_backend,
 * idle_session_timeout, a proxy), and node-postgres reports that with an "error" event, which ends
 * the process when nothing listens to it:
 * - The pool emits it for a client idle in the pool, after discarding that client: the next query
 *   opens a new connection.
 * - A client checked out of the pool, such as a transaction's, emits it itself when its connection
 *   drops between queries or closes after a query's error. Its queries fail, and the pool discards
 *   the client when it is released.
 * Each connection is logged once, by its error's message and code alone: pg-pool attaches the client
 * to an idle client's error, and printing the client prints the database password.
 */
export function handleLostConnections(pool: Pool): void {
  const reported = new WeakSet<object>();
  const report = (client: object | undefined, error: unknown) => {
    if (client) {
      if (reported.has(client)) return;
      reported.add(client);
    }
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: unknown } | null)?.code;
    console.error(`[db] Database connection lost: ${message}${typeof code === "string" ? ` (${code})` : ""}`);
  };
  pool.on("error", (error, client) => report(client, error));
  pool.on("connect", (client) => {
    client.on("error", (error) => report(client, error));
  });
}

export const pool = new Pool({
  connectionString: DATABASE_URL,
});
handleLostConnections(pool);

export interface QueryResultLike<Row = QueryResultRow> {
  rows: Row[];
  rowCount: number;
  command: string;
  fields: unknown[];
}

interface ExecuteObjectInput {
  sql: unknown;
  params?: unknown;
}

function isExecuteObjectInput(value: unknown): value is ExecuteObjectInput {
  return (
    typeof value === "object" &&
    value !== null &&
    "sql" in value &&
    (!("getSQL" in value) || typeof (value as { getSQL?: unknown }).getSQL !== "function")
  );
}

function getExecuteInputError(): Error {
  return new Error(
    'db.execute() expects a Drizzle SQL object or raw SQL string. Do not pass { sql, params }. Use sql`...` or db.executeRaw(queryText, params) instead.',
  );
}

function toQueryResultLike<Row extends QueryResultRow = QueryResultRow>(result: QueryResult<Row>): QueryResultLike<Row> {
  return {
    rows: result.rows,
    rowCount: result.rowCount ?? result.rows.length,
    command: result.command,
    fields: result.fields.map((field) => field.name),
  };
}

const drizzleDb = drizzle(pool);
const db = drizzleDb as typeof drizzleDb & {
  executeRaw: <Row extends QueryResultRow = QueryResultRow>(queryText: string, params?: unknown[]) => Promise<QueryResultLike<Row>>;
};
const originalExecute = drizzleDb.execute.bind(drizzleDb);

db.execute = ((...args: Parameters<typeof drizzleDb.execute>) => {
  if (isExecuteObjectInput(args[0])) {
    throw getExecuteInputError();
  }
  return originalExecute(...args);
}) as typeof drizzleDb.execute;

db.executeRaw = async (queryText, params = []) => {
  const result = await pool.query(queryText, params);
  return toQueryResultLike(result);
};

export default db;
