#!/usr/bin/env bun
// Verifies against real TimescaleDB that the gateway charges every request and settles each call
// once, whatever request IDs clients send. All eight ways to call a model run with real
// authentication, billing and ledger; only the providers are fixtures. Requests share one ID, one
// after the other and at the same time, at the same and at another cost. Clients also leave their
// connection at every moment of a call, or stop reading: an answer from Bedrock is read to its end
// and charged, one from Vertex AI is canceled and free unless it was complete. Also covered: calls
// that settle in one millisecond, a call settled again, long IDs, IDs with a receipt from an
// earlier release, and the reports that count requests.
// Run separately from bun test, whose handler tests mock modules. Only the database this script
// creates is modified; never point it at DATABASE_URL.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import {
  BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand, InvokeModelCommand, InvokeModelWithResponseStreamCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const adminUrl = process.env.TIMESCALE_ADMIN_URL;
if (!adminUrl) throw new Error("TIMESCALE_ADMIN_URL is required (permission to create temporary databases)");
const runId = crypto.randomUUID().replaceAll("-", "");
const database = `request_charging_${runId}`;
await mkdir(".data", { recursive: true });
const scratch = await mkdtemp(".data/request-charging-");
const manifest = { runId, databases: [database], paths: [scratch], created: false, cleanedUp: false };
const saveManifest = () => writeFile(join(scratch, "manifest.json"), JSON.stringify(manifest, null, 2));
await saveManifest();
const admin = new Pool({ connectionString: adminUrl });
let applicationPool: Pool | undefined;

const CLAUDE = "eu.anthropic.claude-opus-5-5";
const GEMINI = "gemini-4-neon";
type User = "alice" | "bob";

/** The fixtures answer with as many output tokens as the question asks for, and count one input token. */
const question = (tokens: number) => `Answer in ${tokens} tokens`;
const tokensAsked = (body: string) => Number(/Answer in (\d+) tokens/.exec(body)![1]);
/** A token costs a thousandth of a dollar. */
const cost = (tokens: number) => (1 + tokens) / 1000;
const total = (costs: number[]) => costs.reduce((sum, value) => sum + Math.round(value * 1000), 0) / 1000;

/** A long answer is far larger than what the sockets between the gateway and its client buffer. */
const LONG = { parts: 3_000, characters: 10_000 };
const answerParts = (body: string): string[] => body.includes("at length") ? Array(LONG.parts).fill("x".repeat(LONG.characters)) : ["Do", "ne."];

/** The calls that reached a provider, those whose answer was read to its end, and those whose connection was closed before. */
const provider = { called: 0, readToTheEnd: 0, canceled: 0 };
/** Holds a provider before it answers (-1), or before one of its answer's events. */
let hold: { before: number; reached: () => void; released: Promise<void> } | undefined;
const pass = async (point: number) => { if (hold?.before === point) { hold.reached(); await hold.released; } };
const events = async function* (values: unknown[]) {
  for (const [index, value] of values.entries()) { await pass(index); yield value; }
  provider.readToTheEnd++;
};
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

BedrockRuntimeClient.prototype.send = async function (command: { input: { body?: Uint8Array } }, options: { abortSignal: AbortSignal }) {
  provider.called++;
  options.abortSignal.addEventListener("abort", () => { provider.canceled++; });
  await pass(-1);
  const { body, ...input } = command.input;
  const request = body ? new TextDecoder().decode(body) : JSON.stringify(input);
  const outputTokens = tokensAsked(request);
  const parts = answerParts(request);
  const usage = { inputTokens: 1, outputTokens, totalTokens: 1 + outputTokens };
  if (command instanceof ConverseCommand) return { output: { message: { role: "assistant", content: [{ text: "Done." }] } }, stopReason: "end_turn", usage };
  if (command instanceof ConverseStreamCommand) return { stream: events([
    { messageStart: { role: "assistant" } }, ...parts.map((text) => ({ contentBlockDelta: { contentBlockIndex: 0, delta: { text } } })),
    { messageStop: { stopReason: "end_turn" } }, { metadata: { usage } },
  ]) };
  if (command instanceof InvokeModelCommand) return { body: bytes({ role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: outputTokens } }) };
  if (command instanceof InvokeModelWithResponseStreamCommand) return { body: events([
    { type: "message_start", message: { role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
    ...parts.map((text) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })),
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: outputTokens } }, { type: "message_stop" },
  ].map((event) => ({ chunk: { bytes: bytes(event) } }))) };
  throw new Error("Unexpected Bedrock command");
} as unknown as typeof BedrockRuntimeClient.prototype.send;

// Vertex AI is a server of its own, so that the gateway really has to close its connection to cancel a request.
const vertex = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 255,
  async fetch(call) {
    provider.called++;
    let over = false;
    call.signal.addEventListener("abort", () => { if (!over) provider.canceled++; });
    const body = await call.text();
    await pass(-1);
    const usage = { prompt_tokens: 1, completion_tokens: tokensAsked(body), total_tokens: 0 };
    if (!(JSON.parse(body) as { stream?: boolean }).stream) {
      over = true;
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }], usage });
    }
    // It reports usage for a part of the answer too, which doesn't make a canceled one cost anything.
    const chunks = [
      ...answerParts(body).map((content, index) => ({ choices: [{ index: 0, delta: { role: "assistant", content } }], ...(index === 0 && { usage: { ...usage, completion_tokens: 1 } }) })),
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, { choices: [], usage },
    ];
    const data = events([...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"]);
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await data.next();
        over = !!next.done;
        if (next.done) controller.close(); else controller.enqueue(new TextEncoder().encode(`data: ${next.value}\n\n`));
      },
    }));
  },
});
const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) =>
  realFetch(String(input instanceof Request ? input.url : input).includes("aiplatform") ? vertex.url : input, init), realFetch);

try {
  await admin.query(`CREATE DATABASE "${database}"`);
  manifest.created = true;
  await saveManifest();
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  process.env.DATABASE_URL = url.toString();
  process.env.BASE_URL = "http://localhost:3000";
  process.env.BETTER_AUTH_SECRET = crypto.randomUUID() + crypto.randomUUID();
  process.env.SETTINGS_ENCRYPTION_KEY = `v1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;
  // App imports must follow the environment setup.
  const { pool } = await import("../backend/db");
  applicationPool = pool;
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  const { addCredits, deductCredits } = await import("../backend/credit-service");
  const { hashApiKey } = await import("../backend/api-key-utils");
  const { encryptSetting } = await import("../backend/settings-crypto");
  const { handleBedrockProxy } = await import("../backend/bedrock-proxy");
  const { handleLiteLLMDailyActivity, handlePublicChatCompletions, handleUsage } = await import("../backend/public-api");
  const { handleManagementApi } = await import("../backend/management-api");

  const FUNDS = 1000;
  const keys = { alice: `aig_alice_${runId}`, bob: `aig_bob_${runId}`, management: `aigm_${runId}` };
  await pool.query(`INSERT INTO "user" (id, username, name, email, role, credit_balance, created_at, updated_at) VALUES
    ('admin', 'admin', 'Admin', 'admin@example.test', 'admin', 0, now(), now()),
    ('alice', 'alice', 'Alice', 'alice@example.test', 'user', 0, now(), now()),
    ('bob', 'bob', 'Bob', 'bob@example.test', 'user', 0, now(), now())`);
  for (const user of ["alice", "bob"] as const) {
    await addCredits({ userId: user, amount: FUNDS, type: "admin_adjustment", description: "Verify funds" });
    await pool.query("INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, created_at) VALUES ($1, $1, 'Verify', $2, $3, now())", [user, await hashApiKey(keys[user]), keys[user].slice(0, 13)]);
  }
  await pool.query("INSERT INTO management_api_keys (id, name, key_hash, key_prefix, scopes, created_by_user_id, created_at) VALUES ('management', 'Verify', $1, $2, $3, 'admin', now())",
    [await hashApiKey(keys.management), keys.management.slice(0, 13), ["usage.read"]]);
  await pool.query("UPDATE aws_configuration SET default_region = 'eu-central-1', access_key_id = 'AKIAVERIFYCHARGE', secret_access_key_envelope = $1 WHERE id = 'main'", [await encryptSetting("not-a-real-secret", "aws:secret-access-key")]);
  await pool.query("UPDATE vertex_configuration SET project_id = 'verify-project', default_location = 'eu', api_key_envelope = $1 WHERE id = 'main'", [await encryptSetting("not-a-real-key", "vertex:api-key")]);
  await pool.query(`INSERT INTO models (id, model_id, name, provider, input_price_per_m_tok, output_price_per_m_tok, max_output_tokens, enabled, created_at, updated_at) VALUES
    ('claude', $1, 'Claude', 'bedrock', 1000, 1000, 64000, true, now(), now()), ('gemini', $2, 'Gemini', 'vertex', 1000, 1000, 64000, true, now(), now())`, [CLAUDE, GEMINI]);

  // The eight ways to call a model.
  type Send = (user: User, requestId: string, tokens: number) => Promise<Response>;
  const post = (user: User, requestId: string, body: unknown) => new Request("http://localhost:3000/", {
    method: "POST", headers: { authorization: `Bearer ${keys[user]}`, "content-type": "application/json", "x-request-id": requestId }, body: JSON.stringify(body),
  });
  const chat = (model: string, stream: boolean): Send => (user, requestId, tokens) =>
    handlePublicChatCompletions(post(user, requestId, { model, stream, messages: [{ role: "user", content: question(tokens) }] }));
  const native = (endpoint: Parameters<typeof handleBedrockProxy>[1]): Send => (user, requestId, tokens) => handleBedrockProxy(post(user, requestId, {
    modelId: CLAUDE, ...(endpoint.startsWith("invoke")
      ? { body: { max_tokens: 50, messages: [{ role: "user", content: question(tokens) }] } }
      : { messages: [{ role: "user", content: [{ text: question(tokens) }] }] }),
  }), endpoint);
  const CHAT = { "chat (Bedrock)": chat(CLAUDE, false), "streamed chat (Bedrock)": chat(CLAUDE, true), "chat (Vertex AI)": chat(GEMINI, false), "streamed chat (Vertex AI)": chat(GEMINI, true) };
  const NATIVE = { converse: native("converse"), "converse-stream": native("converse-stream"), invoke: native("invoke"), "invoke-stream": native("invoke-stream") };

  /** What each user should have been charged, one cost per call. */
  const charged: Record<User, number[]> = { alice: [], bob: [] };
  const balance = async (user: User) => Number((await pool.query(`SELECT credit_balance FROM "user" WHERE id = $1`, [user])).rows[0].credit_balance);
  /** The ledger's events with a request ID, each with the receipt of its settlement. */
  const ledger = async (requestId: string) => (await pool.query(`SELECT e.id, e.user_id AS user, e.credits_consumed::float8 AS cost, r.request_id AS settlement
    FROM credit_events e LEFT JOIN usage_request_receipts r ON r.event_id = e.id AND r.event_time = e.time
    WHERE e.request_id = $1 ORDER BY e.time`, [requestId])).rows as Array<{ id: string; user: User; cost: number; settlement: string | null }>;
  async function checkLedger(requestId: string, expected: Array<{ user: User; cost: number }>, context: string) {
    const rows = await ledger(requestId);
    const summary = (entries: Array<{ user: User; cost: number }>) => entries.map((entry) => `${entry.user} ${entry.cost}`).sort();
    assert.deepEqual(summary(rows), summary(expected), `${context}: one ledger event per request, with its ID and cost`);
    assert.equal(new Set(rows.map((row) => row.settlement)).size, rows.length, `${context}: one receipt per request`);
    assert.ok(rows.every((row) => row.settlement && row.settlement !== requestId), `${context}: receipts have an ID of the gateway's own`);
    for (const user of ["alice", "bob"] as const) assert.equal(await balance(user), total([FUNDS, -total(charged[user])]), `${context}: ${user}'s balance`);
  }
  /** Send a request, and check that its answer has the client's ID and what it cost. */
  async function send(path: string, user: User, requestId: string, tokens: number) {
    const response = await ({ ...CHAT, ...NATIVE } as Record<string, Send>)[path]!(user, requestId, tokens);
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    if (path in NATIVE) assert.equal(response.headers.get("x-request-id"), requestId, path);
    else {
      const answer = path.startsWith("streamed") ? text.split("\n\n").filter((frame) => frame.startsWith("data: {")).map((frame) => JSON.parse(frame.slice(6))).filter((chunk) => chunk.usage).at(-1) : JSON.parse(text);
      assert.deepEqual([answer.id, answer.usage.cost, answer.usage.cost_details.status], [requestId, cost(tokens), "settled"], path);
    }
    charged[user].push(cost(tokens));
    return { user, cost: cost(tokens) };
  }

  // 1. One ID for every request, over all paths and by two users. Earlier releases left receipts with it.
  const ID = "job-842";
  await pool.query(`INSERT INTO usage_request_receipts (request_id, user_id, requested_amount, status, credits_charged, balance_after, partially_charged, created_at)
    VALUES ($1, 'alice', $2, 'complete', $2, 1, false, now())`, [ID, cost(2)]);
  const sent: Array<{ user: User; cost: number }> = [];
  for (const path of Object.keys({ ...CHAT, ...NATIVE })) {
    for (const tokens of [2, 2, 6]) sent.push(await send(path, "alice", ID, tokens));
    await checkLedger(ID, sent, `${path}, one after the other`);
    sent.push(...await Promise.all([2, 6, 2, 6, 2, 6].map((tokens, index) => send(path, index < 4 ? "alice" : "bob", ID, tokens))));
    await checkLedger(ID, sent, `${path}, at the same time`);
  }

  // 2. Calls that settle in the same millisecond share their request ID in the ledger too.
  const RealDate = Date;
  const moment = new RealDate();
  globalThis.Date = class extends RealDate {
    constructor(...values: []) { super(...(values.length ? values : [moment]) as []); }
    static override now() { return moment.getTime(); }
  } as DateConstructor;
  try {
    await Promise.all(Array.from({ length: 40 }, (_, index) => {
      const userId = index % 2 ? "alice" : "bob";
      charged[userId].push(0.001);
      return deductCredits({ userId, amount: 0.001, type: "api", description: "Verify", settlementId: crypto.randomUUID(), requestId: "one-moment" });
    }));
  } finally { globalThis.Date = RealDate; }
  await checkLedger("one-moment", Array.from({ length: 40 }, (_, index) => ({ user: index % 2 ? "alice" as const : "bob" as const, cost: 0.001 })), "one millisecond");
  const moments = await pool.query("SELECT count(DISTINCT time)::int AS times, count(*) FILTER (WHERE date_trunc('milliseconds', time) = $1)::int AS within FROM credit_events WHERE request_id = 'one-moment'", [moment]);
  assert.deepEqual(moments.rows[0], { times: 40, within: 40 }, "events of one millisecond stay in it");

  // 3. Settling a call again charges nothing more, at the same time or later.
  const call = { userId: "alice", amount: 0.25, type: "api", description: "Verify", settlementId: crypto.randomUUID(), requestId: "settled-again" } as const;
  charged.alice.push(call.amount);
  const settlements = await Promise.all(Array.from({ length: 8 }, () => deductCredits(call)));
  settlements.push(await deductCredits(call));
  for (const settlement of settlements) assert.deepEqual(settlement, settlements[0], "every settlement of a call is its first one");
  await assert.rejects(deductCredits({ ...call, amount: 0.5 }), /already settled for another amount/);
  await assert.rejects(deductCredits({ ...call, userId: "bob" }), /already settled for another amount or user/);
  await checkLedger("settled-again", [{ user: "alice", cost: call.amount }], "a call settled again");

  // 4. A client that leaves during the settlement is charged once.
  async function untilWaiting(what: string) {
    const waiting = async () => (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [database])).rows[0].n > 0;
    for (let tries = 0; !await waiting(); tries++) { assert.ok(tries < 200, what); await Bun.sleep(10); }
  }
  for (const [path, stream] of Object.entries({ ...CHAT, ...NATIVE }).filter(([name]) => name.includes("stream"))) {
    const requestId = `left-${path.replace(/\W+/g, "-")}`;
    const lock = await pool.connect();
    try {
      await lock.query("BEGIN");
      await lock.query(`SELECT 1 FROM "user" WHERE id = 'alice' FOR UPDATE`);
      const response = await stream("alice", requestId, 4);
      await untilWaiting(`${path}: the settlement waits`);
      await response.body!.cancel();
    } finally { await lock.query("COMMIT"); lock.release(); }
    charged.alice.push(cost(4));
    for (let tries = 0; !(await ledger(requestId)).length; tries++) { assert.ok(tries < 200, `${path}: the settlement finishes`); await Bun.sleep(10); }
    await Bun.sleep(50);
    await checkLedger(requestId, [{ user: "alice", cost: cost(4) }], `${path}, a client that left`);
  }

  // 5. Clients that leave their connection to a real server. A request that was not sent yet is dropped. An answer from
  // Bedrock is read to its end and charged in full, whether or not any of it was delivered. One from Vertex AI is
  // canceled and free, unless it was complete.
  const { callsFinished } = await import("../backend/provider-calls");
  let requestReceived: (signal: AbortSignal) => void = () => {};
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 255,
    fetch(request) {
      requestReceived(request.signal);
      const { pathname } = new URL(request.url);
      return pathname.startsWith("/v1/") ? handlePublicChatCompletions(request) : handleBedrockProxy(request, pathname.slice(1) as Parameters<typeof handleBedrockProxy>[1]);
    },
  });
  const lines: string[] = [];
  const print = { log: console.log, info: console.info };
  for (const level of ["log", "info"] as const) console[level] = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); print[level](...args); };
  const isStreamed = (path: string) => path.includes("stream");
  const requestTo = (path: string, tokens: number, extra = "") => {
    const text = `${question(tokens)}${extra}`;
    const messages = [{ role: "user", content: text }];
    if (path in CHAT) return { url: `${server.url}v1/chat/completions`, body: JSON.stringify({ model: path.includes("Vertex") ? GEMINI : CLAUDE, stream: isStreamed(path), messages }) };
    return { url: `${server.url}${path}`, body: JSON.stringify({ modelId: CLAUDE, ...(path.startsWith("invoke") ? { body: { max_tokens: 50, messages } } : { messages: [{ role: "user", content: [{ text }] }] }) }) };
  };
  const headers = (requestId: string) => ({ authorization: `Bearer ${keys.alice}`, "content-type": "application/json", "x-request-id": requestId });
  /** Send a request over a connection that is closed once `moment` resolves and `text` has arrived. Resolves when the server knows. */
  async function leave(path: string, requestId: string, tokens: number, moment: Promise<unknown>, text = "") {
    const client = new AbortController();
    const noticed = new Promise<void>((resolve) => { requestReceived = (signal) => signal.addEventListener("abort", () => resolve()); });
    const { url: target, body } = requestTo(path, tokens);
    let received = "";
    const answer = realFetch(target, { method: "POST", headers: headers(requestId), body, signal: client.signal }).then(async (response) => {
      for await (const part of response.body!.pipeThrough(new TextDecoderStream())) received += part;
    });
    await Promise.race([moment, answer.then(() => { throw new Error(`${path}: an answer came before the client left: ${received}`); })]);
    for (let tries = 0; !received.includes(text); tries++) { assert.ok(tries < 200, `${path}: ${text} arrives`); await Bun.sleep(5); }
    client.abort();
    await answer.catch(() => {});
    await noticed;
  }
  const left = { charged: 0, free: 0 };
  try {
    for (const path of Object.keys({ ...CHAT, ...NATIVE })) {
      const name = path.replace(/\W+/g, "-");
      const dropped = `dropped-${name}`;
      const lock = await pool.connect();
      const before = provider.called;
      try {
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE aws_configuration, vertex_configuration IN ACCESS EXCLUSIVE MODE");
        await leave(path, dropped, 3, untilWaiting(`${path}: the request waits`));
      } finally { await lock.query("COMMIT"); lock.release(); }
      await callsFinished();
      assert.equal(provider.called, before, `${path}: nothing is sent for a client that left before`);
      await checkLedger(dropped, [], `${path}, a client that left before its request was sent`);
      assert.equal(lines.filter((line) => line.includes("Client left before the request was sent:") && line.includes(`request=${dropped} `)).length, 1, `${path}: the log says so`);

      // Before the provider answers, and before an event of its answer: the first, the second of its two texts, and
      // the one after them. With Vertex AI, that is the finish reason, and the client leaves once that has arrived.
      const vertexAI = path.includes("Vertex");
      const moments = !isStreamed(path) ? { "before-the-answer": -1 }
        : vertexAI ? { "before-the-answer": -1, "before-its-first-event": 0, "in-the-middle": 1, "after-the-finish-reason": 3 }
        : { "before-the-answer": -1, "before-its-first-event": 0, "in-the-middle": 2, "after-the-text": 3 };
      for (const [moment, point] of Object.entries(moments)) {
        const requestId = `${moment}-${name}`;
        const context = `${path}, a client that left ${moment.replaceAll("-", " ")}`;
        const free = vertexAI && moment !== "after-the-finish-reason";
        const { promise: reached, resolve } = Promise.withResolvers<void>();
        const { promise: released, resolve: release } = Promise.withResolvers<void>();
        const seen = { ...provider };
        hold = { before: point, reached: resolve, released };
        await leave(path, requestId, 7, reached, moment === "after-the-finish-reason" ? '"finish_reason":"stop"' : "");
        if (free) for (let tries = 0; provider.canceled === seen.canceled; tries++) { assert.ok(tries < 200, `${context}: the connection to the provider is closed`); await Bun.sleep(5); }
        release();
        await callsFinished();
        hold = undefined;
        const own = lines.filter((line) => line.includes(`request=${requestId} `));
        if (free) {
          left.free++;
          await checkLedger(requestId, [], context);
          assert.equal(own.filter((line) => line.includes("Client left, answer canceled and not charged:")).length, 1, `${context}: the log says so`);
          assert.ok(!own.some((line) => line.includes("Complete:")), `${context}: nothing is settled`);
          continue;
        }
        left.charged++;
        charged.alice.push(cost(7));
        await checkLedger(requestId, [{ user: "alice", cost: cost(7) }], context);
        assert.equal(provider.canceled, seen.canceled, `${context}: the request isn't canceled`);
        if (isStreamed(path)) assert.equal(provider.readToTheEnd, seen.readToTheEnd + 1, `${context}: the answer is read to its end`);
        const complete = own.filter((line) => line.includes("Complete:"));
        assert.equal(complete.length, 1, `${context}: one line in the log`);
        assert.match(complete[0]!, / charged=0\.008000 .*client=left$/, `${context}: the log says what it cost`);
      }

      // A client that stops reading doesn't hold the provider up, and gets all of its answer once it goes on.
      if (!isStreamed(path)) continue;
      const requestId = `slow-${name}`;
      const { url: target, body } = requestTo(path, 9, " at length");
      const socket = connect(server.port!, "127.0.0.1");
      await new Promise((resolve) => socket.once("connect", resolve));
      socket.pause();
      const whole = provider.readToTheEnd;
      socket.write(`POST ${new URL(target).pathname} HTTP/1.1\r\nhost: gateway\r\nconnection: close\r\ncontent-length: ${body.length}\r\n${Object.entries(headers(requestId)).map(([key, value]) => `${key}: ${value}\r\n`).join("")}\r\n${body}`);
      for (let tries = 0; provider.readToTheEnd === whole; tries++) { assert.ok(tries < 1_000, `${path}: a slow client doesn't hold the answer up`); await Bun.sleep(10); }
      await callsFinished();
      charged.alice.push(cost(9));
      await checkLedger(requestId, [{ user: "alice", cost: cost(9) }], `${path}, a slow client`);
      let size = 0;
      socket.on("data", (part: Buffer) => { size += part.length; });
      await new Promise((resolve, reject) => { socket.once("end", resolve); socket.once("error", reject); socket.resume(); });
      socket.destroy();
      assert.ok(size > LONG.parts * LONG.characters, `${path}: a slow client gets its whole answer (${size} bytes)`);
    }
  } finally {
    Object.assign(console, print);
    await server.stop(true);
  }

  // 6. The native endpoints take IDs of any length. The ledger keeps the first 1,000 characters.
  const random = (from: number, to: number) => Array.from({ length: 4_000 }, () => String.fromCharCode(from + Math.floor(Math.random() * (to - from)))).join("");
  for (const longId of [random(0x21, 0x7e), random(0xc0, 0xff)]) for (const path of Object.keys(NATIVE)) {
    await send(path, "alice", longId, 2);
    const rows = await ledger(longId.slice(0, 1_000));
    assert.ok(rows.length > 0 && rows.every((row) => row.cost === cost(2) && row.settlement), `${path}: a long ID is charged`);
  }

  // 7. Reports count every request.
  const requests = charged.alice.length;
  const spent = total(charged.alice);
  const read = async (response: Response) => { assert.equal(response.status, 200, await response.clone().text()); return await response.json() as any; };
  const usage = await read(await handleUsage(new Request("http://localhost:3000/v1/usage", { headers: { authorization: `Bearer ${keys.alice}` } })));
  assert.deepEqual([usage.requests, usage.credits.used, usage.credits.balance, usage.budget.status, usage.budget.metered_spend], [requests, spent, total([FUNDS, -spent]), "available", spent]);
  const today = new Date().toISOString().slice(0, 10);
  const daily = await read(await handleLiteLLMDailyActivity(new Request(`http://localhost:3000/user/daily/activity?start_date=${today}&end_date=${today}`, { headers: { authorization: `Bearer ${keys.alice}` } })));
  assert.equal(daily.metadata.total_api_requests, requests);
  const management = async (path: string) => read(await handleManagementApi(new Request(`http://localhost:3000/management/v1${path}`, { headers: { authorization: `Bearer ${keys.management}` } })));
  const summary = (await management("/usage/summary?days=1&userId=alice")).data;
  assert.deepEqual([summary.requests, summary.creditsConsumed, summary.byUser[0].requests], [requests, spent, requests]);
  assert.equal((await management("/usage/events?userId=alice&limit=1")).pagination.total, requests + 1, "every request, and the funds");
  assert.equal((await management("/analytics/throughput?timeRange=day&userId=alice")).data.summary.requests, requests);
  const consumed = (await management("/analytics/consumed?timeRange=day&userId=alice")).data as Array<{ consumed: number }>;
  assert.equal(total(consumed.map((point) => point.consumed)), spent);
  const aigctl = async (...args: string[]) => {
    const child = Bun.spawn(["bun", "backend/cli/aigctl.ts", ...args, "-o", "json"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    assert.equal(code, 0, error);
    return JSON.parse(out);
  };
  assert.equal((await aigctl("usage", "summary", "--days", "1", "--user", "alice")).requests, requests);
  const listed = await aigctl("usage", "events", "--user", "alice", "--limit", "1000") as Array<{ id: string; type: string }>;
  assert.equal(new Set(listed.filter((event) => event.type === "usage").map((event) => event.id)).size, requests);

  // 8. Every usage event has a receipt of its own, and every ledger adds up to its balance.
  const paired = await pool.query(`SELECT count(*)::int AS events, count(DISTINCT r.request_id)::int AS receipts
    FROM credit_events e LEFT JOIN usage_request_receipts r ON r.event_id = e.id AND r.event_time = e.time WHERE e.type = 'usage'`);
  assert.deepEqual(paired.rows[0], { events: requests + charged.bob.length, receipts: requests + charged.bob.length });
  const unreconciled = await pool.query(`SELECT u.id FROM "user" u WHERE u.credit_balance <> COALESCE((SELECT SUM(credits_added - credits_consumed) FROM credit_events e WHERE e.user_id = u.id), 0)`);
  assert.deepEqual(unreconciled.rows, []);
  console.log(`Request charging verification passed: ${requests + charged.bob.length} calls charged once each, with repeated IDs on all eight inference paths (in turn and at the same time, same and other cost, two users), an ID with an earlier release's receipt, calls of one millisecond, calls settled again, long IDs, slow clients, and every report's request count. Of the clients that left, ${left.charged} were charged for the whole answer, and ${left.free} got theirs from Vertex AI canceled for free.`);
} finally {
  globalThis.fetch = realFetch;
  await vertex.stop(true);
  await applicationPool?.end();
  try {
    if (manifest.created) await admin.query(`DROP DATABASE "${database}"`);
    manifest.cleanedUp = true;
    await saveManifest();
  } finally { await admin.end(); }
  console.log(`Resource manifest: ${scratch}/manifest.json`);
}
