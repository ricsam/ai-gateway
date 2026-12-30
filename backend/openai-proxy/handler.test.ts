import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { ConverseStreamCommand, InvokeModelWithResponseStreamCommand, type ContentBlock, type ConverseCommandInput, type ConverseStreamOutput } from "@aws-sdk/client-bedrock-runtime";
import type { CapturedReasoning, ReplayEntry } from "./transform/reasoning-replay";
import { transformStream } from "./transform/stream";

// The handler's persistence, authentication, billing, settings, and AWS client
// dependencies are replaced so the full request pipeline runs in memory.
import { resolveModelCatalog, type ModelCatalog, type RoutingAlias, type RoutingApp } from "../model-routing";
type ModelRow = Record<string, unknown>;
let modelRow: ModelRow | null = null;
let aliases: RoutingAlias[] = [];
let apps: RoutingApp[] = [];
let settlements: Record<string, unknown>[] = [];
let remoteImagesEnabled = true;
let settlementFails = false;
let charged = 0.01;
let settlementGate: Promise<void> | undefined;
let admission: { ok: true } | { ok: false; code: string; message: string } = { ok: true };
let sent: Array<{ streaming: boolean; input: ConverseCommandInput }> = [];
let converseOutput: unknown;
let streamEvents: unknown[] = [];
/** What InvokeModelWithResponseStream answers: Claude's own events. */
let invokeEvents: unknown[] = [];
let userId = "user-1234567890";
/** Bedrock rejects a request (when sent, or as the stream's first event) if this returns an error. */
let rejectRequest: ((input: ConverseCommandInput) => Error | undefined) | undefined;
let rejectInStream = false;
/** Bedrock's own rules about tools, which every Converse request in these tests must keep. */
function brokenToolRule({ modelId, messages, toolConfig, additionalModelRequestFields: fields }: ConverseCommandInput): Error | undefined {
  const called = messages?.some(({ content }) => content?.some((block) => block.toolUse || block.toolResult));
  const message = called && !toolConfig ? "The toolConfig field must be defined when using toolUse and toolResult content blocks."
    : /nova|gpt-oss/.test(modelId!) && JSON.stringify(fields ?? {}).includes("tool_choice") ? "Malformed input request: #: extraneous key [tool_choice] is not permitted, please reformat your input and try again."
    : undefined;
  return message ? Object.assign(new Error(message), { name: "ValidationException" }) : undefined;
}
/** Thrown by the stream after its events, as a broken connection or an upstream exception event is. */
let streamFailure: unknown;
/** Awaited before a provider answers, and before each event of a stream. */
let beforeAnswer: (() => Promise<void>) | undefined;
let beforeEvent: ((index: number) => Promise<void> | undefined) | undefined;
/** The signal of every call to a provider. */
let callSignals: AbortSignal[] = [];
async function* paced(events: unknown[], failure?: unknown) {
  for (const [index, event] of events.entries()) { await beforeEvent?.(index); yield event; }
  if (failure !== undefined) throw failure;
}
/** Called when a request is admitted, which is before anything is sent to a provider. */
let onAdmission: (() => void) | undefined;

// In-memory reasoning replay store with the same user/model scoping as the database.
type ReplayRow = ReplayEntry & { userId: string; modelId: string; requestId: string };
let replayEnabled = true;
let replayRows: ReplayRow[] = [];
let replayStoreFails = false;
let replaySaveGate: Promise<void> | undefined;

mock.module("../model-catalog", () => ({
  listAvailableModels: async () => resolveModelCatalog({ models: modelRow ? [modelRow] : [], aliases, apps } as ModelCatalog),
  resolveModel: async (id: string) => resolveModelCatalog({ models: modelRow ? [modelRow] : [], aliases, apps } as ModelCatalog).find((entry) => entry.modelId === id),
}));
mock.module("../proxy-auth", () => {
  const principal = () => ({ userId, credentialType: "api_key", credentialId: "key-1", scopes: new Set(["ai.invoke"]) });
  return {
    authenticateApiKeyPrincipal: async () => ({ ok: true, principal: principal() }),
    authenticateSessionPrincipal: async () => ({ ok: true, principal: { ...principal(), credentialType: "session" } }),
    requireProxyScope: (result: unknown) => result,
  };
});
mock.module("../credit-service", () => ({
  checkBalance: async () => 100,
  checkCreditAdmission: async () => { onAdmission?.(); return admission; },
  NO_COST: { total: 0, inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWrite5mCost: 0, cacheWrite1hCost: 0 },
  calculateCostBreakdown: () => ({ total: 0.01, inputCost: 0.001, outputCost: 0.002, cacheReadCost: 0.003, cacheWrite5mCost: 0.0015, cacheWrite1hCost: 0.0025 }),
  deductCredits: async (input: Record<string, unknown>) => {
    settlements.push(input);
    await settlementGate;
    if (settlementFails) throw new Error("test settlement failure");
    const actualCost = input.amount as number;
    const creditsCharged = Math.min(charged, actualCost);
    return { actualCost, creditsCharged, balanceAfter: 100 - creditsCharged, partiallyCharged: creditsCharged < actualCost };
  },
}));
mock.module("../config-service", () => ({
  getRemoteImageUrlsEnabled: async () => remoteImagesEnabled,
  getReasoningReplayEnabled: async () => replayEnabled,
}));
mock.module("../reasoning-replay-store", () => ({
  loadReplayEntries: async (params: { userId: string; modelId: string; keys: readonly string[] }) => {
    if (replayStoreFails) throw new Error("database unavailable");
    return replayRows.filter((row) => row.userId === params.userId && row.modelId === params.modelId && params.keys.includes(row.lookupKey));
  },
  saveReplayEntry: async (entry: { userId: string; modelId: string; requestId: string; prefixHash: string; predecessorId: string | null; reasoning: CapturedReasoning }) => {
    await replaySaveGate;
    if (replayStoreFails) throw new Error("database unavailable");
    const id = crypto.randomUUID();
    replayRows = replayRows.filter((row) => !(row.userId === entry.userId && row.modelId === entry.modelId && row.lookupKey === entry.reasoning.lookupKey));
    replayRows.push({ id, userId: entry.userId, modelId: entry.modelId, requestId: entry.requestId, prefixHash: entry.prefixHash, predecessorId: entry.predecessorId, ...entry.reasoning });
    return id;
  },
  refreshReplayEntries: async () => {},
}));
mock.module("../bedrock", () => ({
  ProviderNotConfiguredError: class ProviderNotConfiguredError extends Error {},
  getBedrockClient: async () => ({
    send: async (command: { input: ConverseCommandInput }, { abortSignal }: { abortSignal: AbortSignal }) => {
      const streaming = command instanceof ConverseStreamCommand;
      sent.push({ streaming, input: command.input });
      callSignals.push(abortSignal);
      await beforeAnswer?.();
      if (command instanceof InvokeModelWithResponseStreamCommand) {
        return { body: paced(invokeEvents.map((event) => ({ chunk: { bytes: new TextEncoder().encode(JSON.stringify(event)) } })), streamFailure) };
      }
      const rejection = rejectRequest?.(command.input) ?? brokenToolRule(command.input);
      if (rejection && !(streaming && rejectInStream)) throw rejection;
      if (!streaming) return converseOutput;
      return { stream: rejection ? paced([], rejection) : paced(streamEvents, streamFailure) };
    },
  }),
}));

// Vertex AI answers with this body, or streams these events.
let vertexAnswer: unknown;
let vertexRequests: Array<Record<string, unknown>> = [];
let savedSignatures: Array<[string, string]> = [];
const vertexModule = await import("../vertex");
mock.module("../vertex", () => ({
  ...vertexModule,
  getVertexTarget: async () => ({ url: "https://vertex.test/chat/completions", apiKey: "key", projectId: "project", location: "eu" }),
  sendVertexChatCompletion: async (_target: unknown, request: Record<string, unknown>, signal: AbortSignal) => {
    vertexRequests.push(request);
    callSignals.push(signal);
    // Like fetch: a signal that strikes fails the request, or the response while its body is read.
    const struck = new Promise<never>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); });
    struck.catch(() => {});
    await Promise.race([beforeAnswer?.(), struck]);
    if (!Array.isArray(vertexAnswer)) return Response.json(vertexAnswer);
    const events = vertexAnswer.map((event) => JSON.stringify(event));
    const data = paced(streamFailure === undefined ? [...events, "[DONE]"] : events, streamFailure);
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await Promise.race([data.next(), struck]);
        if (next.done) controller.close();
        else controller.enqueue(new TextEncoder().encode(`data: ${next.value}\n\n`));
      },
      // No event is produced before the one before it was read.
    }, { highWaterMark: 0 }));
  },
}));
mock.module("../thought-signature-store", () => ({
  loadThoughtSignatures: async () => new Map(),
  saveThoughtSignatures: async (_scope: unknown, signatures: Map<string, string>) => { savedSignatures.push(...signatures); },
}));

const { handleOpenAIProxy } = await import("./handler");
const { handleBedrockProxy } = await import("../bedrock-proxy");
const { callsFinished } = await import("../provider-calls");
const { UPSTREAM_UNAVAILABLE_MESSAGE } = await import("../upstream-errors");

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function model(overrides: ModelRow = {}): ModelRow {
  return {
    id: "model-1", name: "Opus", createdAt: new Date(0), modelId: "global.anthropic.claude-opus-4-7", inputPricePerMTok: 5, outputPricePerMTok: 25,
    cacheReadPricePerMTok: null, cacheWrite5mPricePerMTok: null, cacheWrite1hPricePerMTok: null,
    managedCache: false, region: null, maxOutputTokens: 64000, thinking: true, reasoningMode: "auto",
    defaultReasoningEffort: null, enabled: true, provider: "bedrock", ...overrides,
  };
}

function call(body: unknown) {
  return handleOpenAIProxy(new Request("https://gateway.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer aig_test" },
    body: JSON.stringify(body),
  }));
}

/**
 * What Converse and ConverseStream answer for the same response. Each returns the requested
 * fields as Claude's own response has them: at the top, or in the `delta` of its last event.
 */
function bedrockAnswers(content: ContentBlock[], stopReason: string, stopDetails?: unknown, outputTokens = 3): void {
  const usage = { inputTokens: 12, outputTokens, totalTokens: 12 + outputTokens };
  converseOutput = {
    output: { message: { role: "assistant", content } }, stopReason, usage,
    ...(stopDetails !== undefined && { additionalModelResponseFields: { stop_details: stopDetails } }),
  };
  streamEvents = [
    { messageStart: { role: "assistant" } },
    ...content.flatMap((block, contentBlockIndex): unknown[] => {
      const delta = (value: unknown) => ({ contentBlockDelta: { contentBlockIndex, delta: value } });
      const { toolUse, reasoningContent, text } = block;
      const events = toolUse
        ? [{ contentBlockStart: { contentBlockIndex, start: { toolUse: { toolUseId: toolUse.toolUseId, name: toolUse.name } } } }, delta({ toolUse: { input: JSON.stringify(toolUse.input) } })]
        : reasoningContent
          ? [delta({ reasoningContent: { text: reasoningContent.reasoningText!.text } }), delta({ reasoningContent: { signature: reasoningContent.reasoningText!.signature } })]
          : [delta({ text })];
      return [...events, { contentBlockStop: { contentBlockIndex } }];
    }),
    { messageStop: { stopReason, ...(stopDetails !== undefined && { additionalModelResponseFields: { delta: { stop_details: stopDetails } } }) } },
    { metadata: { usage } },
  ];
}

beforeEach(() => {
  modelRow = model();
  aliases = []; apps = [];
  remoteImagesEnabled = true;
  sent = [];
  // A complete stream: only messageStop completes a response.
  streamEvents = [{ messageStart: { role: "assistant" } }, { messageStop: { stopReason: "end_turn" } }];
  invokeEvents = [{ type: "message_stop" }];
  streamFailure = undefined;
  beforeAnswer = undefined;
  beforeEvent = undefined;
  callSignals = [];
  onAdmission = undefined;
  settlements = [];
  settlementFails = false;
  charged = 0.01;
  settlementGate = undefined;
  admission = { ok: true };
  userId = "user-1234567890";
  rejectRequest = undefined;
  rejectInStream = false;
  replayEnabled = true;
  replayRows = [];
  replayStoreFails = false;
  replaySaveGate = undefined;
  vertexRequests = [];
  savedSignatures = [];
  converseOutput = {
    output: { message: { role: "assistant", content: [
      { reasoningContent: { reasoningText: { text: "Looking at the image.", signature: "sig" } } },
      { text: "A single transparent pixel." },
    ] } },
    stopReason: "end_turn",
    usage: { inputTokens: 20, outputTokens: 30, totalTokens: 50 },
  };
});

describe("OpenAI-compatible handler", () => {
  for (const code of ["insufficient_credits", "monthly_spend_limit_reached"] as const) {
    test(`refuses with 402 ${code} before calling Bedrock`, async () => {
      const message = code === "insufficient_credits" ? "Insufficient credit balance" : "Monthly spend limit of $300.00 reached; it resets on 2026-12-01 (UTC)";
      admission = { ok: false, code, message };
      const response = await call({ model: "global.anthropic.claude-opus-4-7", messages: [{ role: "user", content: "Hi" }] });
      expect(response.status).toBe(402);
      expect((await response.json()).error).toEqual({ message, type: "invalid_request_error", code });
      const native = await handleBedrockProxy(new Request("https://gateway.test/api/gateway/bedrock/converse", {
        method: "POST", body: JSON.stringify({ modelId: "global.anthropic.claude-opus-4-7", messages: [{ role: "user", content: [{ text: "Hi" }] }] }),
      }), "converse");
      expect(native.status).toBe(402);
      expect(await native.json()).toEqual({ error: { message, code } });
      expect(sent).toHaveLength(0);
      expect(settlements).toHaveLength(0);
    });
  }
  test("stream accounting waits for ledger completion and precedes DONE", async () => {
    let release!: () => void;
    settlementGate = new Promise<void>(resolve => { release = resolve; });
    streamEvents = [{ messageStop: { stopReason: "end_turn" } }, { metadata: { usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } } }];
    const response = await call({ model: "global.anthropic.claude-opus-4-7", stream: true, messages: [{ role: "user", content: "Hi" }] });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let before = "";
    try {
      while (!before.includes('"usage"')) before += decoder.decode((await reader.read()).value);
      expect(before).not.toContain('"cost"');
      expect(before).not.toContain("[DONE]");
    } finally { release(); }
    let after = "";
    while (true) { const part = await reader.read(); if (part.done) break; after += decoder.decode(part.value); }
    expect(after).toContain('"cost":0.01');
    expect(after.indexOf('"cost":0.01')).toBeLessThan(after.indexOf("[DONE]"));
  });
  test("stream TTL details and fallback buckets exactly match billed tokens", async () => {
    for (const cacheDetails of [undefined, [{ ttl: "5m", inputTokens: 7 }, { ttl: "1h", inputTokens: 5 }]]) {
      settlements = [];
      streamEvents = [{ messageStop: { stopReason: "end_turn" } }, { metadata: { usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5,
        cacheReadInputTokens: 10, cacheWriteInputTokens: 12, cacheDetails } } }];
      const response = await call({ model: "global.anthropic.claude-opus-4-7", stream: true, messages: [{ role: "user", content: "Hi" }] });
      const frames = (await response.text()).split("\n\n").filter(f => f.startsWith("data: {")).map(f => JSON.parse(f.slice(6)));
      const details = frames.filter(f => f.usage).at(-1).usage.prompt_tokens_details;
      expect(details.cached_tokens).toBe(settlements[0]!.cacheReadTokens);
      expect(details.cache_write_5m_tokens).toBe(settlements[0]!.cacheWrite5mTokens);
      expect(details.cache_write_1h_tokens).toBe(settlements[0]!.cacheWrite1hTokens);
      expect(details.cache_write_5m_tokens).toBe(cacheDetails ? 7 : 12);
      expect(details.cache_write_1h_tokens).toBe(cacheDetails ? 5 : 0);
    }
  });
  for (const stream of [false, true]) for (const auth of ["api_key", "session"] as const) {
    for (const state of ["full", "partial", "zero", "failed", "unavailable"] as const) {
      test(`authoritative cost ${state} (${auth}, stream=${stream})`, async () => {
        settlementFails = state === "failed";
        charged = state === "zero" ? 0 : state === "partial" ? 0.003 : 0.01;
        const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5, cacheReadInputTokens: 10,
          cacheWriteInputTokens: 12, cacheDetails: [{ ttl: "5m", inputTokens: 8 }, { ttl: "1h", inputTokens: 4 }] };
        converseOutput = { output: { message: { role: "assistant", content: [{ text: "Done" }] } },
          ...(state === "unavailable" ? {} : { usage }) };
        streamEvents = [{ messageStop: { stopReason: "end_turn" } },
          ...(state === "unavailable" ? [] : [{ metadata: { usage } }])];
        const response = await handleOpenAIProxy(new Request("https://gateway.test/v1/chat/completions", {
          method: "POST", headers: { "content-type": "application/json", "x-request-id": "request-cost-test" },
          body: JSON.stringify({ model: "global.anthropic.claude-opus-4-7", stream, messages: [{ role: "user", content: "Hi" }] }),
        }), auth);
        if (auth === "session" && state === "failed") {
          if (stream) {
            expect(response.status).toBe(200);
            await expect(response.text()).rejects.toThrow("playground credits could not be settled");
          } else {
            expect(response.status).toBe(500);
            expect((await response.json()).error).toBeDefined();
          }
          expect(settlements).toHaveLength(1);
          return;
        }
        expect(response.status).toBe(200);
        let result;
        if (stream) {
          const text = await response.text();
          expect(text.trim().endsWith("data: [DONE]")).toBe(true);
          const frames = text.split("\n\n").filter(f => f.startsWith("data: {")).map(f => JSON.parse(f.slice(6)));
          const usages = frames.filter(f => f.usage);
          result = usages.at(-1);
          if (state !== "unavailable") {
            expect(usages).toHaveLength(2);
            expect(usages[0].usage.cost).toBeUndefined();
            expect(usages[0].id).toBe(result.id);
          }
        } else result = await response.json();
        expect(result.id).toBe("request-cost-test");
        const settled = state !== "failed" && state !== "unavailable";
        expect(result.usage.cost_details.status).toBe(settled ? "settled" : state);
        expect(result.usage.cost_details.currency).toBe("USD");
        expect(result.usage.cost).toBe(settled ? charged : undefined);
        expect(settlements).toHaveLength(state === "unavailable" ? 0 : 1);
        if (settled) {
          expect(result.usage.cost_details).toEqual({ currency: "USD", status: "settled", calculated_cost: 0.01,
            input_cost: 0.001, output_cost: 0.002, cache_read_cost: 0.003, cache_write_5m_cost: 0.0015,
            cache_write_1h_cost: 0.0025, partially_charged: charged < 0.01 });
          expect(result.usage.prompt_tokens).toBe(24);
          expect(result.usage.prompt_tokens_details).toEqual({ cached_tokens: 10, cache_creation_tokens: 12,
            cache_write_tokens: 12, cache_write_5m_tokens: 8, cache_write_1h_tokens: 4 });
          expect(result.credit_usage?.credits_charged).toBe(auth === "session" ? charged : undefined);
        } else {
          expect(result.usage.cost_details).toEqual({ currency: "USD", status: state });
          expect(result.credit_usage).toBeUndefined();
        }
      });
    }
  }
  for (const stream of [false, true]) {
    test(`reports all context tokens with separate billing categories (stream=${stream})`, async () => {
      const usage = {
        inputTokens: 2, outputTokens: 510, totalTokens: 512,
        cacheReadInputTokens: 7683, cacheWriteInputTokens: 1412,
        cacheDetails: [{ ttl: "5m", inputTokens: 1000 }, { ttl: "1h", inputTokens: 412 }],
      };
      converseOutput = { output: { message: { role: "assistant", content: [{ text: "Done" }] } }, stopReason: "end_turn", usage };
      streamEvents = [
        { messageStart: { role: "assistant" } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Done" } } },
        { messageStop: { stopReason: "end_turn" } },
        { metadata: { usage } },
      ];
      const response = await call({ model: "global.anthropic.claude-opus-4-7", stream, stream_options: { include_usage: true }, messages: [{ role: "user", content: "Hi" }] });
      expect(response.status).toBe(200);
      const body = stream
        ? (await response.text()).split("\n\n").filter((frame) => frame.startsWith("data: {")).map((frame) => JSON.parse(frame.slice(6))).find((frame) => frame.usage)
        : await response.json();
      expect(body.usage).toMatchObject({
        prompt_tokens: 9097, completion_tokens: 510, total_tokens: 9607,
        prompt_tokens_details: { cached_tokens: 7683, cache_creation_tokens: 1412 },
      });
      expect(settlements).toHaveLength(1);
      expect(settlements[0]).toMatchObject({ inputTokens: 2, outputTokens: 510, cacheReadTokens: 7683, cacheWrite5mTokens: 1000, cacheWrite1hTokens: 412 });
    });
  }

  function configureAlias() {
    aliases = [{ id: "alias-1", modelId: "opus-max-thinking", name: "Opus max", description: null,
      upstreamModelId: "model-1", thinking: true, effort: "max", enabled: true, createdAt: new Date(0) }];
    apps = [{ id: "app-1", name: "chat-app", description: null, enabled: true,
      tiers: [{ name: "max", aliasId: "alias-1" }], createdAt: new Date(0) }];
  }
  test("native Converse and Invoke endpoints resolve and enforce the alias policy", async () => {
    configureAlias();
    for (const endpoint of ["converse", "converse-stream", "invoke", "invoke-stream"] as const) {
      sent = [];
      converseOutput = { body: new TextEncoder().encode('{"usage":{"input_tokens":2,"output_tokens":3}}') };
      const response = await handleBedrockProxy(new Request("https://gateway.test/api/gateway/bedrock/" + endpoint, {
        method: "POST", body: JSON.stringify({ modelId: "chat-app-max", messages: [{ role: "user", content: [{ text: "Hi" }] }],
          additionalModelRequestFields: { thinking: { type: "disabled" }, output_config: { effort: "low" } },
          body: { messages: [{ role: "user", content: "Hi" }], max_tokens: 200, thinking: { type: "disabled" }, output_config: { effort: "low" } } }),
      }), endpoint);
      expect(response.status).toBe(200);
      await response.text();
      expect(sent[0]!.input.modelId).toBe(modelRow!.modelId as string);
      const payload = endpoint.startsWith("invoke")
        ? JSON.parse(new TextDecoder().decode((sent[0]!.input as unknown as { body: Uint8Array }).body))
        : sent[0]!.input.additionalModelRequestFields;
      expect(payload).toMatchObject({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "max" } });
    }
  });
  test("resolves app tiers, pins settings, preserves response ID and bills upstream", async () => {
    configureAlias();
    const response = await call({ model: "chat-app-max", reasoning_effort: "none", thinking: { type: "disabled" }, messages: [{ role: "user", content: "Hi" }] });
    expect(response.status).toBe(200);
    expect((await response.json() as { model: string }).model).toBe("chat-app-max");
    expect(sent[0]!.input).toMatchObject({ modelId: modelRow!.modelId, additionalModelRequestFields: { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "max" } } });
    expect(settlements[0]!.modelId).toBe(modelRow!.modelId);
  });
  test("uses the alias policy for playground and streaming responses", async () => {
    configureAlias();
    streamEvents = [{ messageStart: { role: "assistant" } }, { messageStop: { stopReason: "end_turn" } }, { metadata: { usage: { inputTokens: 2, outputTokens: 3 } } }];
    const response = await handleOpenAIProxy(new Request("https://gateway.test/api/playground/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "opus-max-thinking", stream: true, reasoning_effort: "low", messages: [{ role: "user", content: "Hi" }] }),
    }), "session");
    const text = await response.text();
    expect(text).toContain('"model":"opus-max-thinking"');
    expect(sent[0]!.input.modelId).toBe(modelRow!.modelId as string);
    expect(sent[0]!.input.additionalModelRequestFields).toMatchObject({ output_config: { effort: "max" } });
    expect(text).toContain("credit_usage");
  });
  for (const stream of [false, true]) {
    for (const publicId of ["opus-max-thinking", "chat-app-max"]) {
      test(`client alias respects OpenAI reasoning_effort (${publicId}, stream=${stream})`, async () => {
        configureAlias();
        aliases[0]!.reasoningSource = "client";
        modelRow = model({ modelId: "anthropic.claude-opus-5", defaultReasoningEffort: "high" });
        streamEvents = [{ messageStart: { role: "assistant" } }, { messageStop: { stopReason: "end_turn" } }, { metadata: { usage: { inputTokens: 2, outputTokens: 3 } } }];
        for (const effort of ["low", "none", undefined]) {
          sent = [];
          const response = await call({ model: publicId, stream, reasoning_effort: effort, messages: [{ role: "user", content: "Hi" }] });
          expect(response.status).toBe(200);
          const text = await response.text();
          expect(text).toContain(`"model":"${publicId}"`);
          expect(sent[0]!.input.modelId).toBe(modelRow!.modelId as string);
          expect(sent[0]!.input.additionalModelRequestFields).toEqual(effort === "none"
            ? { thinking: { type: "disabled" } }
            : { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: effort ?? "high" } });
          expect(settlements.at(-1)!.modelId).toBe(modelRow!.modelId);
        }
      });
    }
  }
  test("client alias leaves provider defaults alone when no request or upstream default is set", async () => {
    configureAlias();
    aliases[0]!.reasoningSource = "client";
    aliases[0]!.thinking = false;
    aliases[0]!.effort = null;
    const response = await call({ model: "opus-max-thinking", temperature: 0.3, messages: [{ role: "user", content: "Hi" }] });
    expect(response.status).toBe(200);
    expect(sent[0]!.input.additionalModelRequestFields).toBeUndefined();
    expect(sent[0]!.input.inferenceConfig?.temperature).toBe(0.3);
  });
  test("client aliases retain request validation and model output limits", async () => {
    configureAlias();
    aliases[0]!.reasoningSource = "client";
    for (const options of [{ reasoning_effort: "extreme" }, { max_tokens: 64001 }, { max_output_tokens: 64001 }]) {
      expect((await call({ model: "opus-max-thinking", ...options, messages: [{ role: "user", content: "Hi" }] })).status).toBe(400);
    }
    expect(sent).toHaveLength(0);
  });
  test("client alias respects reasoning capability and budget validation just like a direct model", async () => {
    configureAlias();
    aliases[0]!.reasoningSource = "client";
    modelRow = model({ thinking: false });
    expect((await call({ model: "opus-max-thinking", reasoning_effort: "low", messages: [{ role: "user", content: "Hi" }] })).status).toBe(200);
    expect(sent[0]!.input.additionalModelRequestFields).toBeUndefined();
    sent = [];
    modelRow = model({ modelId: "anthropic.claude-sonnet-4-5", maxOutputTokens: 8000 });
    expect((await call({ model: "opus-max-thinking", reasoning_effort: "high", messages: [{ role: "user", content: "Hi" }] })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });
  test("client alias playground requests respect the requested effort", async () => {
    configureAlias();
    aliases[0]!.reasoningSource = "client";
    const response = await handleOpenAIProxy(new Request("https://gateway.test/api/playground/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "chat-app-max", stream: true, reasoning_effort: "low", messages: [{ role: "user", content: "Hi" }] }),
    }), "session");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"model":"chat-app-max"');
    expect(sent[0]!.input.additionalModelRequestFields).toMatchObject({ output_config: { effort: "low" } });
  });
  test("client aliases preserve native request options on all Bedrock endpoints, including non-Anthropic Invoke", async () => {
    configureAlias();
    aliases[0]!.reasoningSource = "client";
    modelRow = model({ modelId: "openai.gpt-oss-120b-1:0" });
    for (const endpoint of ["converse", "converse-stream", "invoke", "invoke-stream"] as const) {
      sent = [];
      converseOutput = { body: new TextEncoder().encode('{"usage":{"input_tokens":2,"output_tokens":3}}') };
      const response = await handleBedrockProxy(new Request("https://gateway.test/api/gateway/bedrock/" + endpoint, {
        method: "POST", body: JSON.stringify({ modelId: "chat-app-max", messages: [{ role: "user", content: [{ text: "Hi" }] }],
          additionalModelRequestFields: { reasoning_effort: "low" },
          body: { messages: [{ role: "user", content: "Hi" }], max_tokens: 200, reasoning_effort: "low" } }),
      }), endpoint);
      expect(response.status).toBe(200);
      await response.text();
      expect(sent[0]!.input.modelId).toBe(modelRow!.modelId as string);
      const payload = endpoint.startsWith("invoke")
        ? JSON.parse(new TextDecoder().decode((sent[0]!.input as unknown as { body: Uint8Array }).body))
        : sent[0]!.input.additionalModelRequestFields;
      expect(payload).toMatchObject({ reasoning_effort: "low" });
      if (endpoint.startsWith("invoke")) expect(payload.max_tokens).toBe(200);
    }
  });
  test("does not invoke unavailable or invalid aliases", async () => {
    configureAlias();
    modelRow!.enabled = false;
    expect((await call({ model: "chat-app-max", messages: [{ role: "user", content: "Hi" }] })).status).toBe(400);
    modelRow!.enabled = true;
    aliases[0]!.thinking = false;
    expect((await call({ model: "opus-max-thinking", messages: [{ role: "user", content: "Hi" }] })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });
  for (const stream of [false, true]) {
    for (const route of ["direct", "client-alias", "pinned-alias", "app-tier"] as const) {
      test(`forwards max_output_tokens to Bedrock (${route}, stream=${stream})`, async () => {
        configureAlias();
        if (route === "client-alias") aliases[0]!.reasoningSource = "client";
        const modelId = route === "direct" ? modelRow!.modelId
          : route === "app-tier" ? "chat-app-max" : "opus-max-thinking";
        const response = await call({ model: modelId, stream, max_output_tokens: 1234, messages: [{ role: "user", content: "Hi" }] });
        expect(response.status).toBe(200);
        await response.text();
        expect(sent).toHaveLength(1);
        expect(sent[0]!.streaming).toBe(stream);
        expect(sent[0]!.input.inferenceConfig?.maxTokens).toBe(1234);
        expect(sent[0]!.input).not.toHaveProperty("max_output_tokens");
      });
    }
    test(`validates max_output_tokens before calling Bedrock (stream=${stream})`, async () => {
      for (const limit of [0, -1, 1.5, "1234", 64001]) {
        const response = await call({ model: modelRow!.modelId, stream, max_output_tokens: limit, messages: [{ role: "user", content: "Hi" }] });
        expect(response.status).toBe(400);
        expect((await response.json()).error.code).toBe("invalid_max_tokens");
      }
      expect(sent).toHaveLength(0);
    });
    test(`retains the configured default when max_output_tokens is null (stream=${stream})`, async () => {
      const response = await call({ model: modelRow!.modelId, stream, max_output_tokens: null, messages: [{ role: "user", content: "Hi" }] });
      expect(response.status).toBe(200);
      await response.text();
      expect(sent[0]!.input.inferenceConfig?.maxTokens).toBe(64000);
    });
  }

  test("sends images and adaptive effort to Bedrock and returns reasoning", async () => {
    const response = await call({
      model: "global.anthropic.claude-opus-4-7",
      reasoning_effort: "xhigh",
      temperature: 0.7,
      max_completion_tokens: 20000,
      messages: [{ role: "user", content: [
        { type: "text", text: "Describe this image" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
      ] }],
    });
    expect(response.status).toBe(200);
    const payload = await response.json() as { choices: Array<{ message: Record<string, unknown> }> };
    expect(payload.choices[0]?.message).toEqual({ role: "assistant", content: "A single transparent pixel.", reasoning_content: "Looking at the image." });

    const input = sent[0]!.input;
    expect(input.additionalModelRequestFields).toEqual({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "xhigh" } });
    expect(input.inferenceConfig).toEqual({ maxTokens: 20000 });
    const image = input.messages?.[0]?.content?.[1] as { image: { format: string; source: { bytes: Uint8Array } } };
    expect(image.image.format).toBe("png");
    expect(Buffer.from(image.image.source.bytes).toString("base64")).toBe(PNG_BASE64);
  });

  test("applies the model's default effort when the request omits reasoning_effort", async () => {
    modelRow = model({ modelId: "anthropic.claude-sonnet-4-6", defaultReasoningEffort: "medium" });
    expect((await call({ model: "anthropic.claude-sonnet-4-6", messages: [{ role: "user", content: "Hi" }] })).status).toBe(200);
    expect(sent[0]!.input.additionalModelRequestFields).toEqual({ thinking: { type: "adaptive" }, output_config: { effort: "medium" } });
    sent = [];
    expect((await call({ model: "anthropic.claude-sonnet-4-6", reasoning_effort: "none", messages: [{ role: "user", content: "Hi" }] })).status).toBe(200);
    expect(sent[0]!.input.additionalModelRequestFields).toBeUndefined();
  });

  test("ignores reasoning_effort for models without reasoning enabled", async () => {
    modelRow = model({ thinking: false, defaultReasoningEffort: "high" });
    expect((await call({ model: "global.anthropic.claude-opus-4-7", reasoning_effort: "high", temperature: 0.3, messages: [{ role: "user", content: "Hi" }] })).status).toBe(200);
    expect(sent[0]!.input.additionalModelRequestFields).toBeUndefined();
    expect(sent[0]!.input.inferenceConfig?.temperature).toBe(0.3);
  });

  test("keeps the historical budget error for small output limits", async () => {
    modelRow = model({ modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0", maxOutputTokens: 8000 });
    const response = await call({ model: "anthropic.claude-sonnet-4-5-20250929-v1:0", reasoning_effort: "high", messages: [{ role: "user", content: "Hi" }] });
    expect(response.status).toBe(400);
    expect((await response.json() as { error: Record<string, unknown> }).error).toMatchObject({ code: "reasoning_budget_exceeds_model_limit", param: "reasoning_effort" });
    expect(sent).toHaveLength(0);
  });

  test("returns OpenAI-style client errors with parameter paths", async () => {
    const invalidEffort = await call({ model: "m", reasoning_effort: "extreme", messages: [{ role: "user", content: "Hi" }] });
    expect(invalidEffort.status).toBe(400);
    expect((await invalidEffort.json() as { error: Record<string, unknown> }).error).toMatchObject({ code: "invalid_reasoning_effort", param: "reasoning_effort", type: "invalid_request_error" });

    const badImage = await call({ model: "global.anthropic.claude-opus-4-7", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,bm90IGFuIGltYWdl" } }] }] });
    expect(badImage.status).toBe(400);
    expect((await badImage.json() as { error: Record<string, unknown> }).error).toMatchObject({ code: "invalid_image", param: "messages[0].content[0].image_url.url" });

    const privateUrl = await call({ model: "global.anthropic.claude-opus-4-7", messages: [{ role: "user", content: [{ type: "text", text: "?" }, { type: "image_url", image_url: { url: "http://169.254.169.254/latest/meta-data" } }] }] });
    expect(privateUrl.status).toBe(400);
    expect((await privateUrl.json() as { error: Record<string, unknown> }).error).toMatchObject({ code: "invalid_image_url", param: "messages[0].content[1].image_url.url" });
    expect(sent).toHaveLength(0);
  });

  test("rejects image URLs when an administrator disabled downloads", async () => {
    remoteImagesEnabled = false;
    const response = await call({ model: "global.anthropic.claude-opus-4-7", messages: [{ role: "user", content: [{ type: "image_url", image_url: "https://example.com/cat.png" }] }] });
    expect(response.status).toBe(400);
    expect((await response.json() as { error: Record<string, unknown> }).error).toMatchObject({ code: "remote_image_urls_disabled", param: "messages[0].content[0].image_url.url" });
  });

  test("streams reasoning_content before answer text", async () => {
    streamEvents = [
      { messageStart: { role: "assistant" } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "Thinking it through." } } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { signature: "sig" } } } },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "Done." } } },
      { messageStop: { stopReason: "end_turn" } },
      { metadata: { usage: { inputTokens: 5, outputTokens: 9 } } },
    ];
    const response = await call({ model: "global.anthropic.claude-opus-4-7", stream: true, reasoning_effort: "low", messages: [{ role: "user", content: "Hi" }] });
    expect(response.status).toBe(200);
    const frames = (await response.text()).split("\n\n").filter((frame) => frame.startsWith("data: ") && frame !== "data: [DONE]")
      .map((frame) => JSON.parse(frame.slice(6)) as { choices: Array<{ delta: Record<string, unknown> }> });
    const deltas = frames.flatMap((frame) => frame.choices.map((choice) => choice.delta));
    expect(deltas).toContainEqual({ reasoning_content: "Thinking it through." });
    expect(deltas.findIndex((delta) => delta.reasoning_content)).toBeLessThan(deltas.findIndex((delta) => delta.content === "Done."));
    expect(sent[0]).toMatchObject({ streaming: true, input: { additionalModelRequestFields: { output_config: { effort: "low" } } } });
  });
});

describe("request IDs", () => {
  const CLAUDE = "global.anthropic.claude-opus-4-7";
  const GEMINI = "google/gemini-4-neon";
  const STREAMED = ["streamed chat (Bedrock)", "streamed chat (Vertex AI)", "converse-stream", "invoke-stream"] as const;
  const PATHS = ["chat (Bedrock)", "chat (Vertex AI)", "converse", "invoke", ...STREAMED] as const;
  type Path = typeof PATHS[number];
  const answer = { role: "assistant", content: "Done." };

  /** Send a request whose answer reports 2 input and 3 output tokens. */
  function send(path: Path, requestId?: string): Promise<Response> {
    const vertex = path.includes("Vertex");
    const stream = path.startsWith("streamed");
    modelRow = vertex ? model({ modelId: GEMINI, provider: "vertex" }) : model();
    const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5 };
    converseOutput = path === "invoke" ? { body: new TextEncoder().encode('{"content":[{"type":"text","text":"Done."}],"usage":{"input_tokens":2,"output_tokens":3}}') }
      : { output: { message: { role: "assistant", content: [{ text: "Done." }] } }, stopReason: "end_turn", usage };
    streamEvents = [{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Done." } } }, { messageStop: { stopReason: "end_turn" } }, { metadata: { usage } }];
    invokeEvents = [{ type: "message_start", message: { usage: { input_tokens: 2, output_tokens: 1 } } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }];
    const vertexUsage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 };
    vertexAnswer = stream ? [{ choices: [{ index: 0, delta: answer, finish_reason: "stop" }], usage: vertexUsage }] : { choices: [{ index: 0, message: answer, finish_reason: "stop" }], usage: vertexUsage };
    const request = (body: unknown) => new Request("https://gateway.test/", { method: "POST", headers: requestId === undefined ? {} : { "x-request-id": requestId }, body: JSON.stringify(body) });
    if (path.includes("chat")) return handleOpenAIProxy(request({ model: vertex ? GEMINI : CLAUDE, stream, messages: [{ role: "user", content: "Hi" }] }));
    return handleBedrockProxy(request({ modelId: CLAUDE, messages: [{ role: "user", content: [{ text: "Hi" }] }], body: { max_tokens: 50, messages: [{ role: "user", content: "Hi" }] } }), path as "converse");
  }

  /** The request ID an answer has: a chat completion's ID, or the native endpoints' header. */
  async function answered(path: Path, response: Response): Promise<string> {
    expect(response.status).toBe(200);
    const text = await response.text();
    if (!path.includes("chat")) return response.headers.get("x-request-id")!;
    return JSON.parse(path.startsWith("streamed") ? text.split("\n\n").find((frame) => frame.startsWith("data: {"))!.slice(6) : text).id;
  }

  for (const path of PATHS) {
    test(`${path}: every request is settled, under an ID of the gateway's own`, async () => {
      const answers = [await answered(path, await send(path, "job-842")), await answered(path, await send(path, "job-842"))];
      answers.push(...await Promise.all(Array.from({ length: 4 }, async () => answered(path, await send(path, "job-842")))));
      expect(answers).toEqual(Array(6).fill("job-842"));
      // The client's ID stays on each ledger event.
      expect(settlements).toHaveLength(6);
      for (const settlement of settlements) expect(settlement).toMatchObject({ requestId: "job-842", inputTokens: 2, outputTokens: 3, settlementId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      expect(new Set(settlements.map((settlement) => settlement.settlementId)).size).toBe(6);
    });

    test(`${path}: a request without an ID gets one, which is not the settlement's`, async () => {
      const id = await answered(path, await send(path));
      expect(settlements).toMatchObject([{ requestId: id }]);
      expect(settlements[0]!.settlementId).not.toBe(id);
    });
  }

  for (const path of STREAMED) {
    test(`${path}: a client that leaves during the settlement is charged once`, async () => {
      let release!: () => void;
      settlementGate = new Promise<void>((resolve) => { release = resolve; });
      const response = await send(path, "job-842");
      while (!settlements.length) await Bun.sleep(1);
      await response.body!.cancel();
      release();
      await Bun.sleep(5);
      expect(settlements).toHaveLength(1);
    });
  }
});

describe("clients that leave", () => {
  const OPUS_55 = "eu.anthropic.claude-opus-5-5";
  const GEMINI = "google/gemini-4-neon";
  const BEDROCK_STREAMED = ["streamed chat (Bedrock)", "converse-stream", "invoke-stream"] as const;
  const BUFFERED = ["chat (Bedrock)", "chat (Vertex AI)", "converse", "invoke"] as const;
  const PATHS = [...BUFFERED, ...BEDROCK_STREAMED, "streamed chat (Vertex AI)"] as const;
  type Path = typeof PATHS[number];
  const levels = ["error", "warn", "info", "log"] as const;
  let logs: string[];
  let spies: Array<{ mockRestore(): void }> = [];
  beforeEach(() => {
    logs = [];
    spies = levels.map((level) => spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); }));
  });
  afterEach(() => { for (const spy of spies) spy.mockRestore(); });

  const refusal = { type: "refusal", category: "cyber", explanation: null };
  /** An answer in two parts with 12 input and 7 output tokens, or a refusal before any output, on every path. */
  function answers(refused = false): void {
    const text = ["First, ", "second."];
    const output = refused ? 0 : 7;
    const usage = { inputTokens: 12, outputTokens: output, totalTokens: 12 + output };
    const stop = refused ? "content_filtered" : "end_turn";
    streamEvents = [
      { messageStart: { role: "assistant" } },
      ...(refused ? [] : text.map((part) => ({ contentBlockDelta: { contentBlockIndex: 1, delta: { text: part } } }))),
      { messageStop: { stopReason: stop, ...(refused && { additionalModelResponseFields: { delta: { stop_details: refusal } } }) } },
      { metadata: { usage } },
    ];
    invokeEvents = [
      { type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 1 } } },
      ...(refused ? [] : text.map((part) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } }))),
      { type: "message_delta", delta: refused ? { stop_reason: "refusal", stop_details: refusal } : { stop_reason: "end_turn" }, usage: { output_tokens: output } },
      { type: "message_stop" },
    ];
    const vertexUsage = { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 };
    vertexAnswer = [
      ...text.map((content) => ({ choices: [{ index: 0, delta: { role: "assistant", content } }] })),
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: vertexUsage },
    ];
    converseOutput = { output: { message: { role: "assistant", content: [{ text: text.join("") }] } }, stopReason: stop, usage };
  }

  function start(path: Path) {
    const vertex = path.includes("Vertex");
    modelRow = vertex ? model({ modelId: GEMINI, provider: "vertex" }) : model({ modelId: OPUS_55 });
    if (path === "invoke") converseOutput = { body: new TextEncoder().encode('{"content":[{"type":"text","text":"Done."}],"stop_reason":"end_turn","usage":{"input_tokens":12,"output_tokens":7}}') };
    if (path === "chat (Vertex AI)") vertexAnswer = { choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } };
    const client = new AbortController();
    const request = (body: unknown) => new Request("https://gateway.test/", { method: "POST", signal: client.signal, headers: { "x-request-id": "request-left" }, body: JSON.stringify(body) });
    const response = path.includes("chat")
      ? handleOpenAIProxy(request({ model: modelRow.modelId, stream: path.startsWith("streamed"), messages: [{ role: "user", content: "Hi" }] }))
      : handleBedrockProxy(request({ modelId: OPUS_55, messages: [{ role: "user", content: [{ text: "Hi" }] }], additionalModelResponseFieldPaths: ["/delta/stop_details"], body: { max_tokens: 50, messages: [{ role: "user", content: "Hi" }] } }), path as "converse");
    return { client, response };
  }
  /** Hold the provider's stream before one of its events. `reached` resolves once every event before it was read. */
  function holdBefore(index: number) {
    const { promise: gate, resolve: goOn } = Promise.withResolvers<void>();
    const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
    beforeEvent = (next) => { if (next === index) { reach(); return gate; } };
    return { reached, goOn };
  }
  const line = (path: Path, text: string) => logs.filter((entry) => entry.startsWith(`[${path.includes("chat") ? "OpenAI" : "Bedrock"} Proxy] ${text}`));
  /** The whole answer was read, charged once, and logged with what it cost. */
  function expectWholeCharge(path: Path) {
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ amount: 0.01, inputTokens: 12, outputTokens: 7, requestId: "request-left" });
    expect(callSignals).toHaveLength(1);
    expect(callSignals[0]!.aborted).toBe(false);
    expect(line(path, "Complete: request=request-left ")).toEqual([expect.stringMatching(/ charged=0\.010000 .*client=left$/)]);
    expect(logs.filter((entry) => / (failed|canceled)/i.test(entry))).toEqual([]);
  }
  /** The request to the provider was canceled, which costs nothing and is logged once. */
  function expectCanceled(path: Path) {
    expect(settlements).toEqual([]);
    expect(callSignals.map((signal) => signal.aborted)).toEqual([true]);
    expect(line(path, "Client left, answer canceled and not charged: request=request-left ")).toHaveLength(1);
    expect(logs.filter((entry) => /Complete:|failed|reading the answer/i.test(entry))).toEqual([]);
  }
  /** Start a call, and let its client leave before the given event of the stream. */
  async function leaveBefore(path: Path, index: number, way: "connection" | "response") {
    const { reached, goOn } = holdBefore(index);
    const { client, response } = start(path);
    const { body, status } = await response;
    expect(status).toBe(200);
    await reached;
    if (way === "connection") client.abort(); else await body!.cancel();
    goOn();
    await callsFinished();
  }
  /** Start a call, and let its client leave before the provider answers. */
  async function leaveBeforeAnswer(path: Path) {
    const { promise: gate, resolve: goOn } = Promise.withResolvers<void>();
    beforeAnswer = () => gate;
    const { client, response } = start(path);
    while (!callSignals.length) await Bun.sleep(1);
    client.abort();
    goOn();
    await response;
    await callsFinished();
  }

  for (const way of ["connection", "response"] as const) {
    for (const path of BEDROCK_STREAMED) for (const [moment, index] of [["before the first event", 0], ["in the middle", 2], ["after the text", 3]] as const) {
      test(`${path}: an answer whose client leaves ${moment} is read to its end and charged (${way})`, async () => {
        answers();
        await leaveBefore(path, index, way);
        expectWholeCharge(path);
        expect(line(path, "Client left, reading the answer to its end: request=request-left ")).toHaveLength(1);
      });
    }

    for (const [moment, index] of [["before the first event", 0], ["in the middle", 1]] as const) {
      test(`streamed chat (Vertex AI): an answer whose client leaves ${moment} is canceled and free (${way})`, async () => {
        answers();
        // Usage for a part of the answer doesn't change that.
        (vertexAnswer as Array<{ usage?: unknown }>)[0]!.usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };
        await leaveBefore("streamed chat (Vertex AI)", index, way);
        expectCanceled("streamed chat (Vertex AI)");
      });
    }

    for (const [moment, index] of [["before the usage", 3], ["after the usage", 4]] as const) {
      test(`streamed chat (Vertex AI): a complete answer whose client leaves ${moment} is charged (${way})`, async () => {
        answers();
        await leaveBefore("streamed chat (Vertex AI)", index, way);
        expectWholeCharge("streamed chat (Vertex AI)");
        expect(line("streamed chat (Vertex AI)", "Client left, reading the answer to its end: request=request-left ")).toHaveLength(1);
      });
    }
  }

  for (const path of BEDROCK_STREAMED) {
    test(`${path}: a client that leaves before the provider answers is charged for the answer`, async () => {
      answers();
      await leaveBeforeAnswer(path);
      expectWholeCharge(path);
      expect(line(path, "Client left, reading the answer to its end: request=request-left ")).toHaveLength(1);
    });

    test(`${path}: nothing is charged when the provider breaks off without usage after the client left`, async () => {
      answers();
      streamEvents = streamEvents.slice(0, 2);
      invokeEvents = invokeEvents.slice(1, 2);
      streamFailure = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      beforeEvent = async () => { client.abort(); };
      const { client, response } = start(path);
      await response;
      await callsFinished();
      expect(settlements).toEqual([]);
      expect(line(path, "Stream failed: request=request-left ")).toHaveLength(1);
      expect(line(path, "Complete:")).toEqual([]);
    });
  }

  for (const path of ["chat (Bedrock)", "converse", "invoke"] as const) {
    test(`${path}: a client that leaves before the provider answers is charged for the answer`, async () => {
      answers();
      await leaveBeforeAnswer(path);
      expectWholeCharge(path);
    });
  }

  for (const path of ["chat (Vertex AI)", "streamed chat (Vertex AI)"] as const) {
    test(`${path}: a client that leaves before the provider answers costs nothing, and the request is canceled`, async () => {
      answers();
      await leaveBeforeAnswer(path);
      expectCanceled(path);
    });
  }

  for (const path of BUFFERED) {
    test(`${path}: a client that leaves after the answer arrived is charged for it`, async () => {
      answers();
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      settlementGate = gate;
      const { client, response } = start(path);
      while (!settlements.length) await Bun.sleep(1);
      client.abort();
      release();
      await response;
      expectWholeCharge(path);
    });
  }

  test("a Vertex AI answer that breaks off with its client there is charged as reported, also when the client leaves then", async () => {
    answers();
    vertexAnswer = [{ choices: [{ index: 0, delta: { content: "First, " } }], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } }];
    streamFailure = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    settlementGate = gate;
    const { client, response } = start("streamed chat (Vertex AI)");
    await response;
    while (!settlements.length) await Bun.sleep(1);
    client.abort();
    release();
    await callsFinished();
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ inputTokens: 12, outputTokens: 7 });
    expect(callSignals[0]!.aborted).toBe(false);
    expect(logs.filter((entry) => /canceled/i.test(entry))).toEqual([]);
  });

  test("a client that leaves after an error is not logged", async () => {
    for (const path of PATHS) {
      answers();
      beforeAnswer = async () => { throw Object.assign(new Error("Too many tokens"), { name: "ThrottlingException" }); };
      const { client, response } = start(path);
      expect((await response).status).toBeGreaterThanOrEqual(400);
      client.abort();
    }
    expect(logs.filter((entry) => /client left/i.test(entry))).toEqual([]);
  });

  for (const path of PATHS) {
    test(`${path}: a client that leaves before the request is sent costs nothing, and nothing is sent`, async () => {
      answers();
      onAdmission = () => client.abort();
      const { client, response } = start(path);
      expect((await response).status).toBe(400);
      await callsFinished();
      expect([sent, vertexRequests, settlements]).toEqual([[], [], []]);
      expect(line(path, "Client left before the request was sent: request=request-left ")).toHaveLength(1);
    });
  }

  for (const path of BEDROCK_STREAMED) {
    test(`${path}: a refusal that isn't billed stays free without its client`, async () => {
      answers(true);
      beforeEvent = async () => { client.abort(); };
      const { client, response } = start(path);
      await response;
      await callsFinished();
      expect(settlements).toHaveLength(1);
      expect(settlements[0]).toMatchObject({ amount: 0, inputTokens: 12, outputTokens: 0, description: expect.stringMatching(/^Not charged: refused before any output \(cyber\)\./) });
      expect(line(path, "Complete: request=request-left ")).toEqual([expect.stringMatching(/ charged=0\.000000 .*client=left$/)]);
    });
  }

  test("a client that stays is not logged as one that left", async () => {
    for (const path of PATHS) {
      answers();
      await (await start(path).response).text();
      await callsFinished();
    }
    expect(settlements).toHaveLength(PATHS.length);
    expect(logs.filter((entry) => /client left|client=left/i.test(entry))).toEqual([]);
  });

  test("reasoning is stored only for a turn that the client got whole", async () => {
    for (const [index, stored] of [[3, []], [4, ["text"]]] as const) {
      answers();
      replayRows = [];
      streamEvents.splice(1, 0, { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { signature: "sig-1" } } } });
      const { reached, goOn } = holdBefore(index);
      modelRow = model({ modelId: OPUS_55 });
      const client = new AbortController();
      await handleOpenAIProxy(new Request("https://gateway.test/", { method: "POST", signal: client.signal, body: JSON.stringify({ model: OPUS_55, stream: true, reasoning_effort: "high", messages: [{ role: "user", content: "Hi" }] }) }));
      await reached;
      client.abort();
      goOn();
      await callsFinished();
      expect(replayRows.map((row) => row.lookupKey.split(":")[0]!)).toEqual([...stored]);
    }
  });

  test("a request that Bedrock rejects is not sent again without replayed reasoning once the client has left", async () => {
    for (const inStream of [false, true]) {
      answers();
      sent = [];
      rejectInStream = inStream;
      modelRow = model({ modelId: OPUS_55 });
      const client = new AbortController();
      rejectRequest = () => { client.abort(); return Object.assign(new Error("thinking.adaptive.block_binding: Extra inputs are not permitted"), { name: "ValidationException" }); };
      await handleOpenAIProxy(new Request("https://gateway.test/", { method: "POST", signal: client.signal, body: JSON.stringify({ model: OPUS_55, stream: true, reasoning_effort: "high", messages: [{ role: "user", content: "Hi" }] }) }));
      await callsFinished();
      expect(sent).toHaveLength(1);
      expect(settlements).toEqual([]);
    }
  });

  describe("and native streams that end in an error", () => {
    const reset = () => Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });
    for (const path of ["converse-stream", "invoke-stream"] as const) {
      test(`${path}: after the last event, the answer is delivered and charged`, async () => {
        answers();
        streamFailure = reset();
        const text = await (await start(path).response).text();
        const events = path === "converse-stream" ? text.trim().split("\n").length : (text.match(/"type":"(message|content)/g) ?? []).length;
        expect(events).toBe(5);
        expect(settlements).toHaveLength(1);
        expect(settlements[0]).toMatchObject({ amount: 0.01, inputTokens: 12, outputTokens: 7 });
        expect(line(path, "Stream failed after its last event, response kept: request=request-left ")).toHaveLength(1);
      });

      test(`${path}: before it, the client gets the error and nothing is charged`, async () => {
        answers();
        streamEvents.pop(); streamEvents.pop();
        invokeEvents.pop();
        streamFailure = reset();
        const { response } = start(path);
        await expect((await response).text()).rejects.toThrow("Premature close");
        await callsFinished();
        expect(settlements).toEqual([]);
        expect(line(path, "Stream failed: request=request-left ")).toHaveLength(1);
      });
    }

    test("invoke-stream: other models end with Bedrock's metrics", async () => {
      invokeEvents = [{ outputText: "Hi", completionReason: "FINISH", "amazon-bedrock-invocationMetrics": { inputTokenCount: 3, outputTokenCount: 1 } }];
      streamFailure = reset();
      expect(await (await start("invoke-stream").response).text()).toContain('"outputText":"Hi"');
      expect(settlements).toHaveLength(1);
    });
  });
});

describe("reasoning replay through the OpenAI-compatible handler", () => {
  const OPUS_55 = "eu.anthropic.claude-opus-5-5";
  const BINDING_BETA = "thinking-binding-controls-2026-08-01";
  const TOOLS = [{ type: "function", function: { name: "weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }];
  const QUESTION = { role: "user", content: "What is the weather in Stockholm?" };
  const signatureBlock = (signature: string) => ({ reasoningContent: { reasoningText: { text: `Thinking ${signature}.`, signature } } });

  /** One tool step: what Bedrock returns, and what the client sends back afterwards. */
  function toolStep(toolUseId: string, signature: string) {
    const usage = { inputTokens: 10, outputTokens: 20, totalTokens: 30 };
    return {
      events: [
        { messageStart: { role: "assistant" } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: `Thinking ${signature}.` } } } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { signature } } } },
        { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "Checking." } } },
        { contentBlockStart: { contentBlockIndex: 2, start: { toolUse: { toolUseId, name: "weather" } } } },
        { contentBlockDelta: { contentBlockIndex: 2, delta: { toolUse: { input: "{\"city\":\"Stockholm\"}" } } } },
        { messageStop: { stopReason: "tool_use" } },
        { metadata: { usage } },
      ],
      output: {
        output: { message: { role: "assistant", content: [signatureBlock(signature), { text: "Checking." }, { toolUse: { toolUseId, name: "weather", input: { city: "Stockholm" } } }] } },
        stopReason: "tool_use",
        usage,
      },
      history: [
        { role: "assistant", content: "Checking.", tool_calls: [{ id: toolUseId, type: "function", function: { name: "weather", arguments: "{\"city\":\"Stockholm\"}" } }] },
        { role: "tool", tool_call_id: toolUseId, content: "{\"temperature\":18}" },
      ],
    };
  }

  async function run(stepResponse: ReturnType<typeof toolStep>, body: Record<string, unknown>) {
    streamEvents = stepResponse.events;
    converseOutput = stepResponse.output;
    const response = await call({ reasoning_effort: "max", tools: TOOLS, ...body });
    const text = await response.text();
    expect(response.status).toBe(200);
    return text;
  }
  const reasoningIn = (input: ConverseCommandInput) => (input.messages ?? []).flatMap((message) => (message.content ?? []).filter((block) => block.reasoningContent));
  const rejection = (message: string) => Object.assign(new Error(message), { name: "ValidationException" });

  beforeEach(() => { modelRow = model({ modelId: OPUS_55 }); });

  for (const stream of [false, true]) {
    test(`stores Claude's reasoning and sends it back unmodified in the next tool step (stream=${stream})`, async () => {
      const step1 = toolStep("tooluse_1", "sig-1");
      await run(step1, { model: OPUS_55, stream, messages: [QUESTION] });
      expect(sent[0]!.input.additionalModelRequestFields).toEqual({
        thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
        output_config: { effort: "max" },
        anthropic_beta: [BINDING_BETA],
      });
      expect(sent[0]!.input.additionalModelResponseFieldPaths).toEqual(["/stop_details", "/delta/stop_details", "/input_transformations"]);
      expect(replayRows).toHaveLength(1);
      expect(replayRows[0]).toMatchObject({ userId, modelId: OPUS_55, lookupKey: "tool:tooluse_1", predecessorId: null });

      const step2 = toolStep("tooluse_2", "sig-2");
      await run(step2, { model: OPUS_55, stream, messages: [QUESTION, ...step1.history] });
      expect(sent).toHaveLength(2);
      expect(sent[1]!.input.messages![1]!.content).toEqual([
        signatureBlock("sig-1"),
        { text: "Checking." },
        { toolUse: { toolUseId: "tooluse_1", name: "weather", input: { city: "Stockholm" } } },
      ]);
      expect(replayRows[1]).toMatchObject({ lookupKey: "tool:tooluse_2", predecessorId: replayRows[0]!.id });

      await run(toolStep("tooluse_3", "sig-3"), { model: OPUS_55, stream, messages: [QUESTION, ...step1.history, ...step2.history] });
      expect(reasoningIn(sent[2]!.input)).toEqual([signatureBlock("sig-1"), signatureBlock("sig-2")]);
    });
  }

  test("sends reasoning back only to the same user and upstream model", async () => {
    const step1 = toolStep("tooluse_1", "sig-1");
    await run(step1, { model: OPUS_55, messages: [QUESTION] });
    userId = "user-other";
    await run(toolStep("tooluse_2", "sig-2"), { model: OPUS_55, messages: [QUESTION, ...step1.history] });
    expect(reasoningIn(sent[1]!.input)).toEqual([]);
    userId = "user-1234567890";
    modelRow = model({ modelId: "eu.anthropic.claude-sonnet-5-5" });
    await run(toolStep("tooluse_3", "sig-3"), { model: "eu.anthropic.claude-sonnet-5-5", messages: [QUESTION, ...step1.history] });
    expect(reasoningIn(sent[2]!.input)).toEqual([]);
  });

  for (const [stream, where] of [[false, "send"], [true, "send"], [true, "stream"]] as const) {
    test(`retries once without replayed reasoning when Bedrock rejects it (stream=${stream}, ${where})`, async () => {
      const step1 = toolStep("tooluse_1", "sig-1");
      await run(step1, { model: OPUS_55, stream, messages: [QUESTION] });
      rejectRequest = (input) => reasoningIn(input).length > 0 ? rejection("messages.1.content.0: Invalid `signature` in `thinking` block") : undefined;
      rejectInStream = where === "stream";
      const text = await run(toolStep("tooluse_2", "sig-2"), { model: OPUS_55, stream, messages: [QUESTION, ...step1.history] });
      expect(text).toContain("Checking.");
      if (stream) expect(text.trim().endsWith("data: [DONE]")).toBe(true);
      expect(sent).toHaveLength(3);
      expect(reasoningIn(sent[1]!.input)).toHaveLength(1);
      // The retry is the request without anything replay added.
      expect(reasoningIn(sent[2]!.input)).toEqual([]);
      expect(sent[2]!.input.additionalModelRequestFields).toEqual({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "max" } });
      expect(sent[2]!.input.additionalModelResponseFieldPaths).toEqual(["/stop_details", "/delta/stop_details"]);
      // Reasoning produced without the earlier blocks starts a new chain.
      expect(replayRows.find((row) => row.lookupKey === "tool:tooluse_2")?.predecessorId).toBeNull();
      expect(settlements).toHaveLength(2);
    });
  }

  test("leaves out the binding controls for a while after a model rejects them", async () => {
    const HAIKU_55 = "eu.anthropic.claude-haiku-5-5";
    modelRow = model({ modelId: HAIKU_55 });
    rejectRequest = (input) => JSON.stringify(input.additionalModelRequestFields).includes("block_binding")
      ? rejection("thinking.adaptive.block_binding: Extra inputs are not permitted") : undefined;
    await run(toolStep("tooluse_1", "sig-1"), { model: HAIKU_55, messages: [QUESTION] });
    expect(sent).toHaveLength(2);
    await run(toolStep("tooluse_2", "sig-2"), { model: HAIKU_55, messages: [QUESTION] });
    expect(sent).toHaveLength(3);
    expect(sent[2]!.input.additionalModelRequestFields).not.toHaveProperty("anthropic_beta");
  });

  test("budget-thinking Claude models replay without binding controls", async () => {
    const SONNET_45 = "anthropic.claude-sonnet-4-5-20250929-v1:0";
    modelRow = model({ modelId: SONNET_45 });
    const step1 = toolStep("tooluse_1", "sig-1");
    await run(step1, { model: SONNET_45, reasoning_effort: "low", messages: [QUESTION] });
    await run(toolStep("tooluse_2", "sig-2"), { model: SONNET_45, reasoning_effort: "low", messages: [QUESTION, ...step1.history] });
    expect(sent[1]!.input.additionalModelRequestFields).toEqual({ thinking: { type: "enabled", budget_tokens: 1024 } });
    expect(reasoningIn(sent[1]!.input)).toEqual([signatureBlock("sig-1")]);
  });

  test("takes no part when replay is turned off or thinking is off", async () => {
    replayEnabled = false;
    const step1 = toolStep("tooluse_1", "sig-1");
    await run(step1, { model: OPUS_55, messages: [QUESTION] });
    expect(sent[0]!.input.additionalModelRequestFields).toEqual({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "max" } });
    expect(replayRows).toEqual([]);

    replayEnabled = true;
    modelRow = model({ modelId: "anthropic.claude-opus-5" });
    await run(step1, { model: "anthropic.claude-opus-5", reasoning_effort: "none", messages: [QUESTION] });
    expect(sent[1]!.input.additionalModelRequestFields).toEqual({ thinking: { type: "disabled" } });
    expect(replayRows).toEqual([]);
  });

  for (const stream of [false, true]) {
    test(`a failing store never fails the request (stream=${stream})`, async () => {
      replayStoreFails = true;
      const step1 = toolStep("tooluse_1", "sig-1");
      await run(step1, { model: OPUS_55, stream, messages: [QUESTION] });
      await run(toolStep("tooluse_2", "sig-2"), { model: OPUS_55, stream, messages: [QUESTION, ...step1.history] });
      expect(reasoningIn(sent[1]!.input)).toEqual([]);
      expect(settlements).toHaveLength(2);
    });
  }

  test("a stream ends only after its reasoning is stored", async () => {
    let release!: () => void;
    replaySaveGate = new Promise<void>((resolve) => { release = resolve; });
    streamEvents = toolStep("tooluse_1", "sig-1").events;
    const response = await call({ model: OPUS_55, stream: true, reasoning_effort: "max", tools: TOOLS, messages: [QUESTION] });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let before = "";
    try {
      while (!before.includes("\"cost\"")) before += decoder.decode((await reader.read()).value);
      expect(before).not.toContain("[DONE]");
      expect(replayRows).toHaveLength(0);
    } finally { release(); }
    let after = "";
    while (true) { const part = await reader.read(); if (part.done) break; after += decoder.decode(part.value); }
    expect(after).toContain("[DONE]");
    expect(replayRows).toHaveLength(1);
  });
});

describe("requests in which the model must not call a tool", () => {
  const OPUS_55 = "eu.anthropic.claude-opus-5-5";
  const NONE = { tool_choice: { type: "none" } };
  const TOOLS = [{ type: "function", function: { name: "weather", description: "Get weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }];
  const QUESTION = { role: "user", content: "How is the weather in Oslo and in Lund?" };
  const SUMMARIZE = { role: "user", content: "Summarize this conversation." };
  const CITIES = ["Oslo", "Lund", "Rome", "Bern"];

  /** Claude's answer to the latest request: a thought, unless thinking is off, and a tool call while it may call one. */
  function claude(): void {
    const n = sent.length;
    const { toolConfig, additionalModelRequestFields } = sent.at(-1)!.input;
    const fields = (additionalModelRequestFields ?? {}) as { thinking?: { type: string }; tool_choice?: unknown };
    const mayCall = toolConfig !== undefined && fields.tool_choice === undefined;
    bedrockAnswers([
      ...(fields.thinking?.type === "adaptive" ? [{ reasoningContent: { reasoningText: { text: `Thought ${n}.`, signature: `sig-${n}` } } }] : []),
      mayCall ? { toolUse: { toolUseId: `tooluse_${n}`, name: "weather", input: { city: CITIES[n]! } } } : { text: `Answer ${n}.` },
    ], mayCall ? "tool_use" : "end_turn");
  }
  /** What a client sends back after the tool call in the answer to request `n`. */
  const toolTurn = (n: number) => [
    { role: "assistant", content: null, tool_calls: [{ id: `tooluse_${n}`, type: "function", function: { name: "weather", arguments: JSON.stringify({ city: CITIES[n] }) } }] },
    { role: "tool", tool_call_id: `tooluse_${n}`, content: "Rain" },
  ];

  /** An answer as its client puts it together. */
  async function ask(body: Record<string, unknown>) {
    const response = await call(body);
    const text = await response.text();
    expect(response.status).toBe(200);
    const choices: Array<{ delta?: Part; message?: Part; finish_reason: string | null }> = body.stream
      ? text.split("\n\n").filter((frame) => frame.startsWith("data: {")).flatMap((frame) => JSON.parse(frame.slice(6)).choices)
      : JSON.parse(text).choices;
    const parts = choices.map(({ delta, message }) => (delta ?? message)!);
    return { text: parts.map((part) => part.content ?? "").join(""), toolCalls: parts.some((part) => part.tool_calls), finish: choices.at(-1)!.finish_reason };
  }
  type Part = { content?: string | null; tool_calls?: unknown[] };
  const answer = (n: number) => ({ text: `Answer ${n}.`, toolCalls: false, finish: "stop" });
  const signatures = (input: ConverseCommandInput) => (input.messages ?? []).flatMap(({ content }) => (content ?? []).flatMap((block) => block.reasoningContent?.reasoningText?.signature ?? []));

  beforeEach(() => {
    modelRow = model({ modelId: OPUS_55, managedCache: true });
    beforeAnswer = async () => claude();
  });

  for (const stream of [false, true]) for (const route of ["direct model", "client alias", "pinned alias"] as const) for (const thinking of [true, false]) {
    test(`Claude gets a normal step's request and can't call its tools (${route}, stream=${stream}, thinking=${thinking})`, async () => {
      // Opus 5.5 always thinks. Opus 5 can be told not to.
      modelRow = model({ modelId: thinking ? OPUS_55 : "eu.anthropic.claude-opus-5", managedCache: true });
      aliases = [{ id: "alias-1", modelId: "alias", name: "Alias", description: null, upstreamModelId: "model-1", thinking, effort: thinking ? "high" : null,
        reasoningSource: route === "pinned alias" ? "alias" : "client", enabled: true, createdAt: new Date(0) }];
      const options = { model: route === "direct model" ? modelRow.modelId : "alias", ...(route !== "pinned alias" && { reasoning_effort: thinking ? "high" : "none" }), stream, tools: TOOLS };
      const messages: unknown[] = [{ role: "system", content: "Be brief." }, QUESTION];
      for (const n of [1, 2]) {
        expect(await ask({ ...options, messages })).toMatchObject({ toolCalls: true, finish: "tool_calls" });
        messages.push(...toolTurn(n));
      }
      messages.push(SUMMARIZE);
      expect(await ask({ ...options, messages })).toMatchObject({ toolCalls: true, finish: "tool_calls" });
      expect(await ask({ ...options, messages, tool_choice: "none" })).toEqual(answer(4));

      // All but the extra field is the same, so the request reads the prompt cache that the steps before it wrote.
      const [step, none] = sent.slice(-2).map(({ input }) => input) as [ConverseCommandInput, ConverseCommandInput];
      expect(none).toEqual({ ...step, additionalModelRequestFields: { ...(step.additionalModelRequestFields as object), ...NONE } });
      expect(none.toolConfig!.tools!.at(-1)).toEqual({ cachePoint: { type: "default", ttl: "1h" } });
      expect(none.messages!.at(-1)!.content!.at(-1)).toEqual({ cachePoint: { type: "default", ttl: "5m" } });
      expect(signatures(none)).toEqual(thinking ? ["sig-1", "sig-2"] : []);
    });
  }

  for (const [stream, where] of [[false, "send"], [true, "send"], [true, "stream"]] as const) {
    test(`the retry without replayed reasoning can't call a tool either (stream=${stream}, ${where})`, async () => {
      const options = { model: OPUS_55, reasoning_effort: "high", stream, tools: TOOLS };
      await ask({ ...options, messages: [QUESTION] });
      rejectRequest = (input) => signatures(input).length > 0 ? Object.assign(new Error("Invalid `signature` in `thinking` block"), { name: "ValidationException" }) : undefined;
      rejectInStream = where === "stream";
      expect(await ask({ ...options, messages: [QUESTION, ...toolTurn(1), SUMMARIZE], tool_choice: "none" })).toEqual(answer(3));
      const [rejected, retry] = sent.slice(-2).map(({ input }) => input) as [ConverseCommandInput, ConverseCommandInput];
      expect([signatures(rejected), signatures(retry)]).toEqual([["sig-1"], []]);
      expect(retry.toolConfig).toEqual(rejected.toolConfig);
      expect(retry.additionalModelRequestFields).toEqual({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" }, ...NONE });
    });
  }

  test("the conversation's next step has the reasoning of the answer without a tool call too", async () => {
    const options = { model: OPUS_55, reasoning_effort: "high", tools: TOOLS };
    await ask({ ...options, messages: [QUESTION] });
    const messages = [QUESTION, ...toolTurn(1), SUMMARIZE];
    expect(await ask({ ...options, messages, tool_choice: "none" })).toEqual(answer(2));
    await ask({ ...options, messages: [...messages, { role: "assistant", content: "Answer 2." }, { role: "user", content: "And in Rome?" }] });
    expect(signatures(sent[2]!.input)).toEqual(["sig-1", "sig-2"]);
  });

  for (const stream of [false, true]) {
    test(`Claude answers a conversation with tool calls that comes without tools (stream=${stream})`, async () => {
      for (const tool_choice of [undefined, "none"]) {
        expect(await ask({ model: OPUS_55, stream, messages: [QUESTION, ...toolTurn(1), SUMMARIZE], tool_choice })).toEqual(answer(sent.length));
        expect(sent.at(-1)!.input).toMatchObject({
          toolConfig: { tools: [{ toolSpec: { name: "weather", inputSchema: { json: { type: "object", properties: {} } } } }, { cachePoint: {} }] },
          additionalModelRequestFields: NONE,
        });
      }
    });
  }

  const HIDDEN = "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/abc123";
  for (const { modelId, reasoningMode, claude4 } of [
    { modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0", reasoningMode: "auto", claude4: true },
    { modelId: HIDDEN, reasoningMode: "anthropic_adaptive", claude4: true },
    { modelId: HIDDEN, reasoningMode: "auto", claude4: false },
    { modelId: "anthropic.claude-3-7-sonnet-20250219-v1:0", reasoningMode: "auto", claude4: false },
    { modelId: "us.amazon.nova-2-lite-v1:0", reasoningMode: "auto", claude4: false },
    { modelId: "openai.gpt-oss-120b-1:0", reasoningMode: "auto", claude4: false },
  ]) {
    test(`${modelId} (${reasoningMode}) ${claude4 ? "gets Claude's own none" : "gets its tools only where Bedrock requires them"}`, async () => {
      modelRow = model({ modelId, reasoningMode });
      const options = { model: modelId, reasoning_effort: "low", tools: TOOLS, tool_choice: "none" };
      const field = () => (sent.at(-1)!.input.additionalModelRequestFields as { tool_choice?: unknown }).tool_choice;
      await ask({ ...options, messages: [QUESTION, ...toolTurn(1), SUMMARIZE] });
      expect(sent.at(-1)!.input.toolConfig).toEqual({ tools: [{ toolSpec: { name: "weather", description: "Get weather", inputSchema: { json: TOOLS[0]!.function.parameters } } }] });
      expect(field()).toEqual(claude4 ? { type: "none" } : undefined);
      await ask({ ...options, messages: [QUESTION] });
      expect(sent.at(-1)!.input.toolConfig === undefined).toBe(!claude4);
      expect(field()).toEqual(claude4 ? { type: "none" } : undefined);
    });
  }

  test("Gemini and the native endpoints get the request as it is", async () => {
    const native = { modelId: OPUS_55, messages: [{ role: "user", content: [{ text: "Hi" }] }], toolConfig: { tools: [{ toolSpec: { name: "weather", inputSchema: { json: {} } } }] }, additionalModelRequestFields: NONE };
    modelRow = model({ modelId: OPUS_55 });
    const response = await handleBedrockProxy(new Request("https://gateway.test/api/gateway/bedrock/converse", { method: "POST", body: JSON.stringify(native) }), "converse");
    expect(response.status).toBe(200);
    expect(sent.at(-1)!.input as unknown).toEqual(native);

    modelRow = model({ modelId: "google/gemini-4-neon", provider: "vertex" });
    beforeAnswer = undefined;
    vertexAnswer = { choices: [{ index: 0, message: { role: "assistant", content: "Rain." }, finish_reason: "stop" }], usage: {} };
    expect((await ask({ model: "google/gemini-4-neon", messages: [QUESTION, ...toolTurn(1), SUMMARIZE], tools: TOOLS, tool_choice: "none" })).text).toBe("Rain.");
    expect(vertexRequests.at(-1)).toMatchObject({ tools: TOOLS, tool_choice: "none" });
  });
});

describe("lost upstream connections", () => {
  const MODEL = "global.anthropic.claude-opus-4-7";
  const ADDRESS = "10.103.57.41:8080";
  const levels = ["error", "warn", "info", "log"] as const;
  let logs: Record<(typeof levels)[number], string[]>;
  let spies: Array<{ mockRestore(): void }> = [];
  beforeEach(() => {
    logs = { error: [], warn: [], info: [], log: [] };
    spies = levels.map((level) => spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs[level].push(args.map(String).join(" "));
    }));
  });
  afterEach(() => { for (const spy of spies) spy.mockRestore(); });

  /** What the AWS SDK throws, after its retries, when the upstream refuses the connection. */
  const refused = () => Object.assign(new Error(`The pending stream has been canceled (caused by: connect ECONNREFUSED ${ADDRESS})`), {
    code: "ERR_HTTP2_STREAM_CANCEL",
    cause: Object.assign(new Error(`connect ECONNREFUSED ${ADDRESS}`), { code: "ECONNREFUSED", syscall: "connect", address: "10.103.57.41", port: 8080 }),
    $metadata: { attempts: 3, totalRetryDelay: 184 },
  });
  const reset = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  /** The SDK appends this to errors it raises while reading a response, and records the response's status. */
  const HINT = "\n  Deserialization error: to see the raw response, inspect the hidden field {error}.$response on this object.";
  const whileReading = <T extends Error>(error: T) => Object.assign(error, { message: error.message + HINT, $metadata: { httpStatusCode: 200, attempts: 1, totalRetryDelay: 0 } });

  function request(body: Record<string, unknown>, requestId: string, auth: "api_key" | "session" = "api_key") {
    return handleOpenAIProxy(new Request("https://gateway.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": requestId },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Hi" }], ...body }),
    }), auth);
  }

  /** A stream's parsed data events, and whether it ended with [DONE]. */
  async function read(response: Response) {
    const frames = (await response.text()).split("\n\n").filter((frame) => frame.startsWith("data: "));
    return {
      done: frames.at(-1) === "data: [DONE]",
      data: frames.filter((frame) => frame !== "data: [DONE]").map((frame) => JSON.parse(frame.slice(6))),
    };
  }
  const choices = (data: Array<{ choices?: Array<{ delta: { content?: string }; finish_reason: string | null }> }>) =>
    data.flatMap((chunk) => chunk.choices ?? []);

  const partial = [
    { messageStart: { role: "assistant" } },
    { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "The quick " } } },
    { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "brown " } } },
  ];
  const usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 };
  const interrupted = {
    message: "The upstream model provider's stream ended before the response was complete",
    type: "server_error",
    code: "stream_interrupted",
    param: null,
  };

  for (const stream of [false, true]) {
    test(`a refused connection is 503 service_unavailable without the upstream's address (stream=${stream})`, async () => {
      rejectRequest = () => refused();
      const response = await request({ stream }, "request-refused");
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body).toEqual({ error: { message: UPSTREAM_UNAVAILABLE_MESSAGE, type: "server_error", code: "service_unavailable" } });
      expect(JSON.stringify(body)).not.toMatch(/10\.103|ECONNREFUSED|cancel/i);
      expect(settlements).toHaveLength(0);
      const line = logs.error.find((entry) => entry.includes("Upstream unavailable"));
      expect(line).toContain(`request=request-refused model=${MODEL} stream=${stream} status=503 code=service_unavailable`);
      // Operators still see what failed, and where.
      expect(line).toContain(`ECONNREFUSED ${ADDRESS}`);
      expect(line).toContain("attempts=3");
    });
  }

  test("reset, timed-out and failed HTTP/2 connections, DNS failures and gateway statuses are 503 too", async () => {
    const failures = [
      reset(),
      Object.assign(new Error(`connect ETIMEDOUT ${ADDRESS}`), { code: "ETIMEDOUT" }),
      Object.assign(new Error("Socket timed out without establishing a connection within 1000 ms"), { name: "TimeoutError" }),
      new Error("HTTP/2 stream is abnormally aborted in mid-communication with result code 2."),
      new Error("Unexpected error: http2 request did not get a response"),
      Object.assign(new Error("getaddrinfo ENOTFOUND shim.internal"), { code: "ENOTFOUND" }),
      Object.assign(new Error("UnknownError"), { name: "UnknownError", $fault: "server", $metadata: { httpStatusCode: 502 } }),
      // A non-streaming response cut off mid-body: the HTTP/2 stream ends cleanly and the JSON is incomplete.
      whileReading(new SyntaxError("JSON Parse error: Expected '}'")),
    ];
    for (const stream of [false, true]) {
      for (const failure of failures) {
        rejectRequest = () => failure;
        const response = await request({ stream }, "request-down");
        expect(response.status).toBe(503);
        expect((await response.json()).error).toEqual({ message: UPSTREAM_UNAVAILABLE_MESSAGE, type: "server_error", code: "service_unavailable" });
      }
    }
    expect(logs.error.filter((entry) => entry.includes("Upstream unavailable: request=request-down"))).toHaveLength(failures.length * 2);
  });

  test("Bedrock's errors keep their status and message; the gateway's own errors keep theirs in the log", async () => {
    const cases: Array<[Error, number, Record<string, unknown>]> = [
      [Object.assign(new Error("Too many requests, please wait before trying again."), { name: "ThrottlingException", $fault: "client", $metadata: { httpStatusCode: 429 } }),
        429, { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Too many requests, please wait before trying again." }],
      [Object.assign(new Error("Bedrock is unable to process your request."), { name: "ServiceUnavailableException", $fault: "server", $metadata: { httpStatusCode: 503 } }),
        503, { type: "server_error", code: "service_unavailable", message: "Bedrock is unable to process your request." }],
      [Object.assign(new Error("The system encountered an unexpected error during processing."), { name: "InternalServerException", $fault: "server", $metadata: { httpStatusCode: 500 } }),
        500, { type: "server_error", code: "internal_error", message: "The system encountered an unexpected error during processing." }],
      // An exception event that opens the stream: the SDK raises it from send() without its type.
      [whileReading(new Error("Too many requests, please wait before trying again.")),
        500, { type: "server_error", code: "internal_error", message: "Too many requests, please wait before trying again." }],
      [new TypeError("Cannot read properties of undefined (reading 'usage')"),
        500, { type: "server_error", code: "internal_error", message: "Internal server error" }],
    ];
    for (const [failure, status, error] of cases) {
      rejectRequest = () => failure;
      const response = await request({}, "request-error");
      expect(response.status).toBe(status);
      expect((await response.json()).error).toEqual(error);
    }
    expect(logs.warn.some((entry) => entry.includes("Upstream error: request=request-error") && entry.includes("ThrottlingException"))).toBe(true);
    expect(logs.error.some((entry) => entry.includes("Request failed: request=request-error") && entry.includes("reading 'usage'"))).toBe(true);
  });

  test("a stream that ends before messageStop ends with an error event instead of [DONE]", async () => {
    streamEvents = partial;
    const response = await request({ stream: true }, "request-cut");
    expect(response.status).toBe(200);
    const { data, done } = await read(response);
    expect(done).toBe(false);
    expect(choices(data).map((choice) => choice.delta.content).join("")).toBe("The quick brown ");
    expect(choices(data).every((choice) => choice.finish_reason === null)).toBe(true);
    // No usage chunk makes the cut-off response look finished: the error is the last event.
    expect(data.filter((chunk) => chunk.usage)).toEqual([]);
    expect(data.at(-1)).toEqual({ error: interrupted });
    expect(settlements).toHaveLength(0);
    const line = logs.error.find((entry) => entry.includes("Stream failed"));
    expect(line).toContain(`Stream failed: request=request-cut model=${MODEL} after=`);
    expect(line).toContain("received=messageStart:1,contentBlockDelta:2 usage=none error=the upstream ended the stream before messageStop");
  });

  test("a stream cut inside an event, or by a broken connection, ends with the same error event", async () => {
    for (const failure of [new Error("Truncated event message received."), reset()]) {
      streamEvents = partial;
      streamFailure = failure;
      const { data, done } = await read(await request({ stream: true }, "request-cut"));
      expect(done).toBe(false);
      expect(data.at(-1)).toEqual({ error: interrupted });
    }
    const lines = logs.error.filter((entry) => entry.includes("Stream failed: request=request-cut"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("error=Error: Truncated event message received.");
    expect(lines[1]).toContain("error=Error(ECONNRESET): read ECONNRESET");
  });

  test("usage that arrived before the stream was cut is charged, and settled before the error event", async () => {
    streamEvents = [...partial, { metadata: { usage } }];
    const { data, done } = await read(await request({ stream: true }, "request-cut-billed"));
    expect(done).toBe(false);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ requestId: "request-cut-billed", inputTokens: 11, outputTokens: 7 });
    expect(data.at(-2).usage).toMatchObject({ prompt_tokens: 11, completion_tokens: 7, cost: 0.01, cost_details: { status: "settled" } });
    expect(data.at(-1)).toEqual({ error: interrupted });
    expect(logs.error.find((entry) => entry.includes("Stream failed"))).toContain("usage=reported");
    expect(logs.log.some((entry) => entry.includes("Complete: request=request-cut-billed") && entry.includes("stop=interrupted"))).toBe(true);
  });

  test("an exception the upstream sends mid-stream ends the response with its error", async () => {
    const cases: Array<[unknown, Record<string, unknown>]> = [
      // AWS SDK 3.1003 throws a stream's exception event as the event's bare structure.
      [{ message: "Too many requests, please wait before trying again." },
        { type: "server_error", code: "upstream_error", message: "Too many requests, please wait before trying again." }],
      [Object.assign(new Error("Too many requests, please wait before trying again."), { name: "ThrottlingException", $fault: "client", $metadata: {} }),
        { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Too many requests, please wait before trying again." }],
      [new TypeError("Cannot read properties of undefined (reading 'text')"),
        { type: "server_error", code: "internal_error", message: "The response failed before it was complete" }],
    ];
    for (const [failure, error] of cases) {
      streamEvents = partial;
      streamFailure = failure;
      const { data, done } = await read(await request({ stream: true }, "request-exception"));
      expect(done).toBe(false);
      expect(data.at(-1)).toEqual({ error: { ...error, param: null } });
    }
  });

  test("a failure after messageStop keeps the complete response", async () => {
    streamEvents = [...partial, { messageStop: { stopReason: "end_turn" } }, { metadata: { usage } }];
    streamFailure = reset();
    const { data, done } = await read(await request({ stream: true }, "request-late"));
    expect(done).toBe(true);
    expect(data.some((chunk) => chunk.error)).toBe(false);
    expect(choices(data).at(-1)?.finish_reason).toBe("stop");
    expect(settlements).toHaveLength(1);
    expect(logs.warn.some((entry) => entry.includes("Stream failed after messageStop, response kept: request=request-late"))).toBe(true);
  });

  test("a complete stream without usage still ends with [DONE] and logs its request", async () => {
    const { data, done } = await read(await request({ stream: true }, "request-no-usage"));
    expect(done).toBe(true);
    expect(data.at(-1).usage.cost_details).toEqual({ currency: "USD", status: "unavailable" });
    expect(logs.warn).toContain(`[OpenAI Proxy] Stream completed with no usage metadata: request=request-no-usage model=${MODEL} stop=end_turn`);
  });

  test("the playground gets the same error event", async () => {
    streamEvents = partial;
    const { data, done } = await read(await request({ stream: true }, "request-playground", "session"));
    expect(done).toBe(false);
    expect(data.at(-1)).toEqual({ error: interrupted });
  });

  test("native Bedrock endpoints answer a refused connection with 503 service_unavailable", async () => {
    rejectRequest = () => refused();
    for (const endpoint of ["converse", "converse-stream", "invoke"] as const) {
      const response = await handleBedrockProxy(new Request("https://gateway.test/api/gateway/bedrock/" + endpoint, {
        method: "POST",
        headers: { "x-request-id": "request-native" },
        body: JSON.stringify({ modelId: MODEL, messages: [{ role: "user", content: [{ text: "Hi" }] }], body: { messages: [{ role: "user", content: "Hi" }], max_tokens: 20 } }),
      }), endpoint);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { message: UPSTREAM_UNAVAILABLE_MESSAGE, code: "service_unavailable" } });
    }
    const lines = logs.error.filter((entry) => entry.includes("[Bedrock Proxy] Upstream unavailable: request=request-native"));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain(`ECONNREFUSED ${ADDRESS}`);
  });
});

describe("safety refusals", () => {
  const OPUS_55 = "eu.anthropic.claude-opus-5-5";
  const EXPLANATION = "This request was declined because it could enable cyber harm.";
  const CYBER = { type: "refusal", category: "cyber", explanation: EXPLANATION };
  const PROVIDER_TEXT = "The model provider's safety check stopped this response.";
  const GUARDRAIL_TEXT = "An Amazon Bedrock guardrail stopped this response.";
  const QUESTION = { role: "user", content: "How is the weather?" };
  const PARTIAL: ContentBlock = { text: "Let me check." };
  const THOUGHT: ContentBlock = { reasoningContent: { reasoningText: { text: "Secret plan.", signature: "sig-1" } } };
  const TOOL_USE = { toolUse: { toolUseId: "tooluse_1", name: "weather", input: { city: "Oslo" } } } satisfies ContentBlock;
  const TOOL_CALL = { id: "tooluse_1", type: "function", function: { name: "weather", arguments: "{\"city\":\"Oslo\"}" } };
  const levels = ["error", "warn", "info", "log"] as const;
  let logs: string[];
  let spies: Array<{ mockRestore(): void }> = [];

  beforeEach(() => {
    modelRow = model({ modelId: OPUS_55 });
    logs = [];
    spies = levels.map((level) => spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); }));
  });
  afterEach(() => { for (const spy of spies) spy.mockRestore(); });

  /** A stream's events, without the ID, time and model they share, and whether it ended with [DONE]. */
  async function read(response: Response) {
    expect(response.status).toBe(200);
    const frames = (await response.text()).split("\n\n").filter((frame) => frame.startsWith("data: ")).map((frame) => frame.slice(6));
    const events = frames.filter((frame) => frame !== "[DONE]").map((frame) => JSON.parse(frame) as { choices: unknown[]; usage?: Record<string, unknown> });
    return { done: frames.at(-1) === "[DONE]", choices: events.flatMap((event) => event.choices), usages: events.flatMap((event) => event.usage ?? []) };
  }

  const chunk = (delta: Record<string, unknown>) => ({ index: 0, delta, finish_reason: null, logprobs: null });
  const role = chunk({ role: "assistant", content: "" });
  const partialChunk = chunk({ content: "Let me check." });
  const toolChunks = [
    chunk({ tool_calls: [{ index: 0, id: "tooluse_1", type: "function", function: { name: "weather", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "{\"city\":\"Oslo\"}" } }] }),
  ];

  const cases: Array<{ name: string; answer: Parameters<typeof bedrockAnswers>; streamed: unknown[]; content: string | null; refusal: string; stop_details: unknown }> = [
    { name: "before any output", answer: [[], "content_filtered", CYBER], streamed: [role], content: null, refusal: EXPLANATION, stop_details: CYBER },
    { name: "after partial text", answer: [[PARTIAL], "content_filtered", CYBER], streamed: [role, partialChunk], content: "Let me check.", refusal: EXPLANATION, stop_details: CYBER },
    { name: "after a complete tool call", answer: [[PARTIAL, TOOL_USE], "content_filtered", CYBER], streamed: [role, partialChunk, ...toolChunks],
      content: "Let me check.", refusal: EXPLANATION, stop_details: CYBER },
    { name: "with null details", answer: [[], "content_filtered", { type: "refusal", category: null, explanation: null }], streamed: [role],
      content: null, refusal: PROVIDER_TEXT, stop_details: { type: "refusal", category: null, explanation: null } },
    { name: "with a category but no explanation", answer: [[], "content_filtered", { type: "refusal", category: "frontier_llm", explanation: null }], streamed: [role],
      content: null, refusal: PROVIDER_TEXT, stop_details: { type: "refusal", category: "frontier_llm", explanation: null } },
    { name: "without details", answer: [[], "content_filtered"], streamed: [role],
      content: null, refusal: PROVIDER_TEXT, stop_details: { type: "refusal", category: null, explanation: null } },
    { name: "with Claude's own stop reason", answer: [[], "refusal", CYBER], streamed: [role], content: null, refusal: EXPLANATION, stop_details: CYBER },
    { name: "by the customer's guardrail", answer: [[PARTIAL], "guardrail_intervened"], streamed: [role, partialChunk],
      content: "Let me check.", refusal: GUARDRAIL_TEXT, stop_details: { type: "refusal", category: "guardrail", explanation: null } },
  ];
  for (const { name, answer, streamed, content, refusal, stop_details } of cases) {
    test(`a buffered refusal ${name}`, async () => {
      bedrockAnswers(...answer);
      const body = await (await call({ model: OPUS_55, messages: [QUESTION] })).json();
      expect(body.choices).toEqual([{ index: 0, message: { role: "assistant", content, refusal }, finish_reason: "content_filter", logprobs: null, stop_details }]);
      expect(body.usage).toMatchObject({ prompt_tokens: 12, completion_tokens: 3, cost: 0.01, cost_details: { status: "settled" } });
      expect(settlements).toHaveLength(1);
    });

    test(`a streamed refusal ${name}`, async () => {
      bedrockAnswers(...answer);
      const { choices, usages, done } = await read(await call({ model: OPUS_55, stream: true, messages: [QUESTION] }));
      expect(choices).toEqual([
        ...streamed,
        chunk({ refusal }),
        { index: 0, delta: {}, finish_reason: "content_filter", logprobs: null, stop_details },
      ]);
      // Reported and, with 3 output tokens, charged like any response, and then complete.
      expect(usages).toHaveLength(2);
      expect(usages[1]).toMatchObject({ prompt_tokens: 12, completion_tokens: 3, cost: 0.01, cost_details: { status: "settled" } });
      expect(settlements).toHaveLength(1);
      expect(settlements[0]).toMatchObject({ inputTokens: 12, outputTokens: 3 });
      expect(done).toBe(true);

      // transformStream builds the same stream.
      const frames: string[] = [];
      for await (const frame of transformStream((async function* () { yield* streamEvents as ConverseStreamOutput[]; })(), OPUS_55)) frames.push(frame);
      expect(frames.slice(0, -1).flatMap((frame) => JSON.parse(frame.slice(6)).choices)).toEqual(choices);
    });
  }

  for (const stream of [false, true]) {
    test(`the reasoning of a refused response is neither stored nor sent back (stream=${stream})`, async () => {
      const ask = async (messages: unknown[]) => {
        const response = await call({ model: OPUS_55, stream, reasoning_effort: "high", tools: [{ type: "function", function: { name: "weather" } }], messages });
        expect(response.status).toBe(200);
        return response.text();
      };
      bedrockAnswers([THOUGHT, PARTIAL, TOOL_USE], "content_filtered", CYBER);
      const refused = await ask([QUESTION]);
      expect(replayRows).toEqual([]);
      // What streamed before the refusal stays; a buffered refusal holds the text only.
      expect(refused.includes("Secret plan.")).toBe(stream);

      // The same response without the refusal is stored, and its turn gets its reasoning back.
      bedrockAnswers([THOUGHT, PARTIAL, TOOL_USE], "tool_use", null);
      await ask([QUESTION]);
      expect(replayRows.map((row) => row.lookupKey)).toEqual(["tool:tooluse_1"]);
      const turn = [{ role: "assistant", content: "Let me check.", tool_calls: [TOOL_CALL] }, { role: "tool", tool_call_id: "tooluse_1", content: "Rain" }];
      await ask([QUESTION, ...turn]);
      expect(sent[2]!.input.messages![1]!.content).toEqual([THOUGHT, PARTIAL, TOOL_USE]);
    });

    test(`a refusal's log line names its category, never what was said (stream=${stream})`, async () => {
      // `none` is Claude's null category. `missing` is a refusal without the details that the request asked for.
      const answers: Array<[details: unknown, category: string]> = [
        [CYBER, "cyber"], [{ ...CYBER, category: null }, "none"], [{ type: "refusal", explanation: EXPLANATION }, "missing"], [null, "missing"], [undefined, "missing"],
      ];
      for (const [details] of answers) {
        bedrockAnswers([THOUGHT, PARTIAL], "content_filtered", details);
        await (await call({ model: OPUS_55, stream, messages: [QUESTION] })).text();
      }
      // Other models aren't asked, so nothing is missing.
      const NOVA = "us.amazon.nova-2-lite-v1:0";
      modelRow = model({ modelId: NOVA });
      await (await call({ model: NOVA, stream, messages: [QUESTION] })).text();
      const lines = logs.filter((line) => line.includes("Stop reason:")).map((line) => line.replace(/request=\S+/, "request=…"));
      expect(lines).toEqual([...answers.map(([, category]) => [OPUS_55, category]), [NOVA, "none"]].map(([modelId, category]) =>
        `[OpenAI Proxy] Stop reason: request=… model=${modelId} stream=${stream} stop=content_filtered category=${category}`));
      expect(logs.join("\n")).not.toMatch(/cyber harm|Secret plan|Let me check/);
    });

    test(`only Claude models are asked for stop_details (stream=${stream})`, async () => {
      await (await call({ model: OPUS_55, stream, messages: [QUESTION] })).text();
      modelRow = model({ modelId: "us.amazon.nova-2-lite-v1:0" });
      await (await call({ model: "us.amazon.nova-2-lite-v1:0", stream, messages: [QUESTION] })).text();
      expect(sent[0]!.input.additionalModelResponseFieldPaths).toEqual(["/stop_details", "/delta/stop_details"]);
      expect(sent[1]!.input).not.toHaveProperty("additionalModelResponseFieldPaths");
    });

    test(`a refused turn that a client sends back is still valid input (stream=${stream})`, async () => {
      const history = [
        QUESTION, { role: "assistant", content: null, refusal: EXPLANATION },
        QUESTION, { role: "assistant", content: "Let me check.", refusal: EXPLANATION },
        QUESTION, { role: "assistant", content: [{ type: "refusal", refusal: EXPLANATION }] },
        QUESTION,
      ];
      expect((await call({ model: OPUS_55, stream, messages: history })).status).toBe(200);
      const question = { text: "How is the weather?" };
      expect(sent[0]!.input.messages).toEqual([
        { role: "user", content: [question, question] },
        { role: "assistant", content: [PARTIAL] },
        { role: "user", content: [question] },
        { role: "assistant", content: [{ text: EXPLANATION }] },
        { role: "user", content: [question] },
      ]);
    });
  }

  describe("cost what the provider bills", () => {
    const NATIVE = ["converse", "converse-stream", "invoke", "invoke-stream"] as const;
    const PATHS = ["chat completion", "streamed chat completion", ...NATIVE] as const;
    type Path = typeof PATHS[number];
    interface Refused { name: string; content?: ContentBlock[]; details?: unknown; outputTokens?: number; stopReason?: string }
    const refusal = (category: string | null) => ({ type: "refusal", category, explanation: EXPLANATION });

    /** Claude's own form of a Converse content block, as InvokeModel returns it. */
    function claudeBlock({ text, toolUse, reasoningContent }: ContentBlock) {
      if (toolUse) return { type: "tool_use", id: toolUse.toolUseId, name: toolUse.name, input: toolUse.input };
      if (reasoningContent) return { type: "thinking", thinking: reasoningContent.reasoningText!.text, signature: reasoningContent.reasoningText!.signature };
      return { type: "text", text };
    }

    /** The same response in Claude's own form: sets the events of its stream, whose blocks start empty, and returns the body. */
    function claudeAnswers({ content = [], details, outputTokens = 0, stopReason = "refusal" }: Refused): Record<string, unknown> {
      const blocks = content.map(claudeBlock);
      const usage = { input_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      const end = { stop_reason: stopReason, stop_sequence: null, ...(details !== undefined && { stop_details: details }) };
      const message = { id: "msg_bdrk_1", type: "message", role: "assistant", model: "claude-opus-5-5" };
      invokeEvents = [
        // The first event counts tokens too, which the last one's count includes.
        { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_details: null, usage: { ...usage, output_tokens: 2 } } },
        ...blocks.flatMap((block, index): unknown[] => [
          { type: "content_block_start", index, content_block: { ...block, ...(block.type === "text" ? { text: "" } : block.type === "thinking" ? { thinking: "", signature: "" } : { input: {} }) } },
          { type: "content_block_delta", index, delta: block.type === "text" ? { type: "text_delta", text: block.text }
            : block.type === "thinking" ? { type: "thinking_delta", thinking: block.thinking } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } },
          { type: "content_block_stop", index },
        ]),
        { type: "message_delta", delta: end, usage: { output_tokens: outputTokens } },
        { type: "message_stop", "amazon-bedrock-invocationMetrics": { inputTokenCount: 12, outputTokenCount: outputTokens } },
      ];
      return { ...message, content: blocks, ...end, usage: { ...usage, output_tokens: outputTokens } };
    }

    /** Send a request that gets this response, and return the answer with what the ledger recorded. */
    async function refuse(path: Path, refused: Refused, auth: "api_key" | "session" = "api_key") {
      const { content = [], details, outputTokens = 0, stopReason } = refused;
      const body = claudeAnswers(refused);
      bedrockAnswers(content, stopReason ?? "content_filtered", details, outputTokens);
      if (path === "invoke") converseOutput = { body: new TextEncoder().encode(JSON.stringify(body)) };
      settlements = [];
      const modelId = modelRow!.modelId;
      const native = NATIVE.find((endpoint) => endpoint === path);
      const response = await (native
        ? handleBedrockProxy(new Request(`https://gateway.test/api/gateway/bedrock/${native}`, {
          method: "POST", body: JSON.stringify({ modelId, ...(native.startsWith("invoke") ? { body: { messages: [QUESTION], max_tokens: 50 } } : { messages: [{ role: "user", content: [{ text: "Hi" }] }] }) }),
        }), native)
        : handleOpenAIProxy(new Request("https://gateway.test/v1/chat/completions", {
          method: "POST", body: JSON.stringify({ model: modelId, stream: path === "streamed chat completion", messages: [QUESTION] }),
        }), auth));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(settlements).toHaveLength(1);
      return { text, settlement: settlements[0]! };
    }

    const FREE: Array<Refused & { note: string }> = [
      ...["cyber", "cryptanalysis", "general_harms"].map((category) => ({ name: category, details: refusal(category), note: `Not charged: refused before any output (${category}).` })),
      { name: "no named category", details: refusal(null), note: "Not charged: refused before any output." },
      { name: "one output token without any content", details: CYBER, outputTokens: 1, note: "Not charged: refused before any output (cyber)." },
      { name: "an empty text", details: CYBER, content: [{ text: "" }], note: "Not charged: refused before any output (cyber)." },
    ];
    const CHARGED: Refused[] = [
      ...["bio", "frontier_llm", "reasoning_extraction"].map((category) => ({ name: category, details: refusal(category) })),
      { name: "a category the gateway doesn't know", details: refusal("weather") },
      { name: "a blank category", details: refusal("") },
      { name: "details without a category", details: { type: "refusal", explanation: EXPLANATION } },
      { name: "null details", details: null },
      { name: "no details", details: undefined },
      // Content is output whatever the count says, and so is more than one token without content.
      { name: "a text before it", details: CYBER, content: [PARTIAL] },
      { name: "a tool call before it", details: CYBER, content: [TOOL_USE] },
      { name: "thinking before it", details: CYBER, content: [THOUGHT] },
      { name: "two output tokens without any content", details: CYBER, outputTokens: 2 },
      { name: "a text and its tokens", details: refusal(null), content: [PARTIAL], outputTokens: 7 },
    ];
    const NOTHING = { amount: 0, inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWrite5mCost: 0, cacheWrite1hCost: 0 };
    const DESCRIPTIONS: Record<Path, string> = {
      "chat completion": `Chat completion using ${OPUS_55}`, "streamed chat completion": `Streaming chat completion using ${OPUS_55}`,
      converse: `Bedrock converse call to ${OPUS_55}`, "converse-stream": `Bedrock converse-stream call to ${OPUS_55}`,
      invoke: `Bedrock invoke call to ${OPUS_55}`, "invoke-stream": `Bedrock invoke-stream call to ${OPUS_55}`,
    };

    for (const path of PATHS) {
      test(`${path}: nothing for a refusal before any output that isn't billed`, async () => {
        for (const { note, ...refused } of FREE) {
          const { settlement } = await refuse(path, refused);
          // The tokens stay as reported, and the usage history says why they cost nothing.
          expect(settlement, refused.name).toMatchObject({ ...NOTHING, inputTokens: 12, outputTokens: refused.outputTokens ?? 0, description: `${note} ${DESCRIPTIONS[path]}` });
        }
      });

      test(`${path}: the reported tokens for every other refusal`, async () => {
        for (const refused of CHARGED) {
          const { settlement } = await refuse(path, refused);
          expect(settlement, refused.name).toMatchObject({ amount: 0.01, inputTokens: 12, outputTokens: refused.outputTokens ?? 0, description: DESCRIPTIONS[path] });
        }
      });

      test(`${path}: the reported tokens for another provider's filter and for a guardrail`, async () => {
        const refused = { name: "guardrail", details: CYBER, stopReason: "guardrail_intervened" };
        expect((await refuse(path, refused)).settlement.amount).toBe(0.01);
        const free = { name: "cyber", details: CYBER };
        modelRow = model({ modelId: "us.amazon.nova-2-lite-v1:0" });
        expect((await refuse(path, free)).settlement.amount).toBe(0.01);
        // An ID that hides the model is Claude when it is configured as Claude.
        const profile = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6";
        modelRow = model({ modelId: profile });
        expect((await refuse(path, free)).settlement.amount).toBe(0.01);
        modelRow = model({ modelId: profile, reasoningMode: "anthropic_adaptive" });
        expect((await refuse(path, free)).settlement.amount).toBe(0);
      });
    }

    for (const path of ["chat completion", "streamed chat completion"] as const) {
      test(`${path}: a free refusal reports its tokens and a settled cost of 0`, async () => {
        for (const auth of ["api_key", "session"] as const) {
          const { text } = await refuse(path, { name: "cyber", details: CYBER, outputTokens: 1 }, auth);
          const body = path === "chat completion" ? JSON.parse(text)
            : text.split("\n\n").filter((frame) => frame.startsWith("data: {")).map((frame) => JSON.parse(frame.slice(6))).filter((event) => event.usage).at(-1);
          expect(body.usage).toEqual({
            prompt_tokens: 12, completion_tokens: 1, total_tokens: 13, cost: 0,
            cost_details: { currency: "USD", status: "settled", calculated_cost: 0, input_cost: 0, output_cost: 0, cache_read_cost: 0, cache_write_5m_cost: 0, cache_write_1h_cost: 0, partially_charged: false },
          });
          expect(body.credit_usage).toEqual(auth === "session" ? { actual_cost: 0, credits_charged: 0, balance_after: 100, partially_charged: false } : undefined);
        }
      });
    }

    test("native requests and responses pass through as they are", async () => {
      const refused = { name: "cyber", details: CYBER, outputTokens: 1 };
      const answers: string[] = [];
      for (const path of NATIVE) answers.push((await refuse(path, refused)).text);
      const claude = claudeAnswers(refused);
      bedrockAnswers([], "content_filtered", CYBER, 1);
      expect(answers).toEqual([JSON.stringify(converseOutput), streamEvents.map((event) => `${JSON.stringify(event)}\n`).join(""), JSON.stringify(claude), invokeEvents.map((event) => JSON.stringify(event)).join("")]);
      // The gateway doesn't ask for the details of a native request that didn't.
      expect(sent).toHaveLength(4);
      for (const { input } of sent) expect(input).not.toHaveProperty("additionalModelResponseFieldPaths");
    });

    test("a streamed InvokeModel response is charged for the counts it ends with", async () => {
      // The first event's 2 tokens are part of the 90, and a reported 0 is a count, not a gap to estimate.
      for (const outputTokens of [90, 0]) {
        const answered = { name: "answer", content: [PARTIAL], stopReason: "end_turn", details: null, outputTokens };
        expect((await refuse("invoke-stream", answered)).settlement).toMatchObject({ amount: 0.01, inputTokens: 12, outputTokens });
      }
      // Without any usage, both counts are estimated from the sizes, and such a refusal is charged.
      claudeAnswers({ name: "cyber", details: CYBER });
      invokeEvents = invokeEvents.map((event) => JSON.parse(JSON.stringify(event, (key, value) => key === "usage" ? undefined : value)));
      settlements = [];
      await (await handleBedrockProxy(new Request("https://gateway.test/api/gateway/bedrock/invoke-stream", {
        method: "POST", body: JSON.stringify({ modelId: OPUS_55, body: { messages: [QUESTION], max_tokens: 50 } }),
      }), "invoke-stream")).text();
      expect(settlements[0]!.amount).toBe(0.01);
      expect(settlements[0]!.inputTokens).toBeGreaterThan(12);
      expect(settlements[0]!.outputTokens).toBeGreaterThan(100);
    });
  });

  describe("by Gemini on Vertex AI", () => {
    const NEON = "google/gemini-4-neon";
    const vertexUsage = { prompt_tokens: 14, completion_tokens: 0, total_tokens: 14 };
    const signed = { google: { thought_signature: "signature" } };
    const call1 = { index: 0, id: "call_1", type: "function", function: { name: "weather", arguments: "{}" }, extra_content: signed };
    beforeEach(() => { modelRow = model({ modelId: NEON, provider: "vertex" }); });
    const stopDetails = (category: string | null) => ({ type: "refusal", category, explanation: null });

    for (const [finish_reason, category] of [["content_filter: PROHIBITED_CONTENT", "prohibited_content"], ["content_filter", null]] as const) {
      test(`a buffered refusal (${finish_reason})`, async () => {
        // A blocked prompt has no message at all; a blocked answer can have text and a tool call.
        vertexAnswer = { choices: [{ finish_reason, index: 0 }], usage: vertexUsage };
        const blocked = await (await call({ model: NEON, messages: [QUESTION] })).json();
        vertexAnswer = { choices: [{ finish_reason, index: 0, message: { role: "assistant", content: "Let me check.", tool_calls: [call1], extra_content: signed } }], usage: vertexUsage };
        const partial = await (await call({ model: NEON, messages: [QUESTION] })).json();
        for (const [body, content] of [[blocked, null], [partial, "Let me check."]] as const) {
          expect(body.choices).toEqual([{
            index: 0, message: { role: "assistant", content, refusal: PROVIDER_TEXT }, finish_reason: "content_filter", logprobs: null, stop_details: stopDetails(category),
          }]);
          expect(body.usage).toMatchObject({ prompt_tokens: 14, cost: 0.01, cost_details: { status: "settled" } });
        }
        expect(savedSignatures).toEqual([]);
        expect(logs.filter((line) => line.includes("Stop reason:"))).toHaveLength(2);
        expect(logs.find((line) => line.includes("Stop reason:"))).toEndWith(` model=${NEON} stream=false stop=content_filter category=${category ?? "none"}`);
      });

      test(`a streamed refusal (${finish_reason})`, async () => {
        const ending = [chunk({ refusal: PROVIDER_TEXT }), { index: 0, delta: {}, finish_reason: "content_filter", logprobs: null, stop_details: stopDetails(category) }];
        vertexAnswer = [{ choices: [{ finish_reason, index: 0 }], usage: vertexUsage }];
        const blocked = await read(await call({ model: NEON, stream: true, messages: [QUESTION] }));
        expect(blocked.choices).toEqual([role, ...ending]);

        const text = { role: "assistant", content: "Let me check." };
        const toolCall = { role: "assistant", tool_calls: [call1] };
        vertexAnswer = [
          { choices: [{ delta: text, index: 0 }] },
          { choices: [{ delta: toolCall, index: 0 }] },
          { choices: [{ delta: { role: "assistant", content: "" }, finish_reason, index: 0 }], usage: vertexUsage },
        ];
        const partial = await read(await call({ model: NEON, stream: true, messages: [QUESTION] }));
        expect(partial.choices).toEqual([chunk(text), chunk(toolCall), ...ending]);
        for (const { usages, done } of [blocked, partial]) {
          expect(usages).toEqual([expect.objectContaining({ prompt_tokens: 14, cost: 0.01 })]);
          expect(done).toBe(true);
        }
        expect(settlements).toHaveLength(2);
        expect(savedSignatures).toEqual([]);
        expect(logs.find((line) => line.includes("Stop reason:"))).toEndWith(` model=${NEON} stream=true stop=content_filter category=${category ?? "none"}`);
      });
    }

    test("answers keep their shape and their signatures", async () => {
      const message = { role: "assistant", content: "Rain.", extra_content: signed };
      vertexAnswer = { choices: [{ finish_reason: "stop", index: 0, message }], usage: vertexUsage };
      const body = await (await call({ model: NEON, messages: [QUESTION] })).json();
      expect(body.choices).toEqual([{ index: 0, message, finish_reason: "stop", logprobs: null }]);
      vertexAnswer = [{ choices: [{ delta: message, finish_reason: "stop", index: 0 }], usage: vertexUsage }];
      const { choices } = await read(await call({ model: NEON, stream: true, messages: [QUESTION] }));
      expect(choices).toEqual([{ index: 0, delta: message, finish_reason: "stop", logprobs: null }]);
      expect(savedSignatures.map(([, signature]) => signature)).toEqual(["signature", "signature"]);
      expect(logs.some((line) => line.includes("Stop reason:"))).toBe(false);
    });

    test("a refused turn that a client sends back is still valid input", async () => {
      vertexAnswer = { choices: [{ finish_reason: "stop", index: 0, message: { role: "assistant", content: "Rain." } }], usage: vertexUsage };
      const refused = { role: "assistant", content: null, refusal: PROVIDER_TEXT };
      const part = { role: "assistant", content: [{ type: "refusal", refusal: PROVIDER_TEXT }] };
      expect((await call({ model: NEON, messages: [QUESTION, refused, QUESTION, part, QUESTION] })).status).toBe(200);
      expect(vertexRequests[0]!.messages).toEqual([
        QUESTION, { role: "assistant", content: null }, QUESTION, { role: "assistant", content: PROVIDER_TEXT }, QUESTION,
      ]);
    });
  });
});
