import {
  ConverseCommand,
  ConverseStreamCommand,
  InvokeModelCommand,
  InvokeModelWithResponseStreamCommand,
  type BedrockRuntimeClient,
  type ConverseCommandInput,
  type ConverseStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { resolveModel } from "./model-catalog";
import { applyAliasConverse, applyAliasInvoke } from "./alias-reasoning";
import { ReasoningConfigError } from "./openai-proxy/transform/reasoning";
import { getBedrockClient, ProviderNotConfiguredError } from "./bedrock";
import { calculateCostBreakdown, checkCreditAdmission, deductCredits, NO_COST, type CostBreakdown } from "./credit-service";
import { authenticateApiKeyPrincipal, requireProxyScope, type ProxyPrincipal } from "./proxy-auth";
import { addConverseCachePoints } from "./openai-proxy/transform/cache-converse";
import { addInvokeCacheControl, type AnthropicInvokeBody } from "./openai-proxy/transform/cache-invoke";
import {
  emptyCacheUsage,
  extractConverseCacheUsage,
  extractInvokeCacheUsage,
  extractInvokeStreamingCacheUsage,
  extractStreamingCacheUsage,
  mergeCacheUsage,
  type AnthropicStreamEvent,
  type CacheUsage,
} from "./openai-proxy/transform/cache-usage";
import { bedrockRefusal, isOutput, unbilledRefusal, withNote, type Refusal } from "./openai-proxy/transform/refusal";
import { isControllerClosedError } from "./stream-utils";
import {
  describeError,
  isUnreadableUpstreamResponse,
  isUpstreamAnswer,
  isUpstreamConnectionError,
  isUpstreamGatewayStatus,
  UPSTREAM_UNAVAILABLE_MESSAGE,
  upstreamMessage,
} from "./upstream-errors";

export type BedrockProxyEndpoint = "invoke" | "invoke-stream" | "converse" | "converse-stream";

type ProxyBody = { modelId: string; body?: unknown; [key: string]: unknown };
type ModelInfo = {
  modelId: string;
  inputPricePerMTok: number;
  outputPricePerMTok: number;
  cacheReadPricePerMTok: number | null;
  cacheWrite5mPricePerMTok: number | null;
  cacheWrite1hPricePerMTok: number | null;
  managedCache: boolean;
  region: string | null;
  reasoningMode: string | null;
};

function failure(message: string, status: number, code: string): Response {
  return Response.json({ error: { message, code } }, { status });
}

function mapError(error: unknown, context: { requestId: string; modelId: string; endpoint: BedrockProxyEndpoint }): Response {
  if (error instanceof ReasoningConfigError) return failure(error.message, 400, error.code);
  if (error instanceof ProviderNotConfiguredError) return failure(error.message, 503, "provider_not_configured");
  const where = `request=${context.requestId} model=${context.modelId} endpoint=${context.endpoint}`;
  // A failed or broken connection names the upstream's address: keep it in the log.
  if (isUpstreamConnectionError(error) || isUnreadableUpstreamResponse(error) || isUpstreamGatewayStatus(error)) {
    console.error(`[Bedrock Proxy] Upstream unavailable: ${where} error=${describeError(error)}`);
    return failure(UPSTREAM_UNAVAILABLE_MESSAGE, 503, "service_unavailable");
  }
  const name = error instanceof Error ? error.name : "";
  const message = upstreamMessage(error) ?? "Bedrock request failed";
  const mapped: Record<string, [number, string]> = {
    AccessDeniedException: [403, "access_denied"],
    ThrottlingException: [429, "rate_limit_exceeded"],
    ResourceNotFoundException: [404, "model_not_found"],
    ValidationException: [400, "invalid_request"],
    ModelTimeoutException: [408, "timeout"],
    ServiceUnavailableException: [503, "service_unavailable"],
  };
  const [status, code] = Object.hasOwn(mapped, name) ? mapped[name]! : [500, "internal_error"];
  if (status !== 500) return failure(message, status, code);
  console.error(`[Bedrock Proxy] Request failed: ${where} error=${describeError(error)}`);
  // An answer from Bedrock keeps its message; the gateway's own errors don't leak theirs.
  return failure(isUpstreamAnswer(error) ? message : "Internal server error", status, code);
}

function bodyBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value === undefined || value === null) return new Uint8Array();
  return new TextEncoder().encode(JSON.stringify(value));
}

function cost(model: ModelInfo, inputTokens: number, outputTokens: number, cache: CacheUsage): CostBreakdown {
  return calculateCostBreakdown({
    inputTokens,
    outputTokens,
    inputPricePerMTok: model.inputPricePerMTok,
    outputPricePerMTok: model.outputPricePerMTok,
    cacheReadTokens: cache.cacheReadTokens,
    cacheWrite5mTokens: cache.cacheWrite5mTokens,
    cacheWrite1hTokens: cache.cacheWrite1hTokens,
    cacheReadPricePerMTok: model.cacheReadPricePerMTok ?? undefined,
    cacheWrite5mPricePerMTok: model.cacheWrite5mPricePerMTok ?? undefined,
    cacheWrite1hPricePerMTok: model.cacheWrite1hPricePerMTok ?? undefined,
  });
}

async function settle(params: {
  principal: ProxyPrincipal;
  endpoint: BedrockProxyEndpoint;
  requestId: string;
  settlementId: string;
  model: ModelInfo;
  inputTokens: number;
  outputTokens: number;
  cache: CacheUsage;
  refusal: Refusal | null;
  /** Whether the model generated anything: a refusal before any output can be free. */
  hasOutput: boolean;
}) {
  const unbilled = unbilledRefusal(params);
  const breakdown = unbilled ? NO_COST : cost(params.model, params.inputTokens, params.outputTokens, params.cache);
  return deductCredits({
    userId: params.principal.userId,
    amount: breakdown.total,
    type: "api",
    description: withNote(unbilled, `Bedrock ${params.endpoint} call to ${params.model.modelId}`),
    settlementId: params.settlementId,
    requestId: params.requestId,
    apiKeyId: params.principal.credentialType === "api_key" ? params.principal.credentialId : undefined,
    source: "api",
    modelId: params.model.modelId,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    cacheReadTokens: params.cache.cacheReadTokens,
    cacheWrite5mTokens: params.cache.cacheWrite5mTokens,
    cacheWrite1hTokens: params.cache.cacheWrite1hTokens,
    inputCost: breakdown.inputCost,
    outputCost: breakdown.outputCost,
    cacheReadCost: breakdown.cacheReadCost,
    cacheWrite5mCost: breakdown.cacheWrite5mCost,
    cacheWrite1hCost: breakdown.cacheWrite1hCost,
  });
}

export async function handleBedrockProxy(request: Request, endpoint: BedrockProxyEndpoint): Promise<Response> {
  const auth = requireProxyScope(await authenticateApiKeyPrincipal(request), "ai.invoke");
  if (!auth.ok) return failure(auth.message, auth.status, auth.code);

  let body: ProxyBody;
  try {
    body = await request.json() as ProxyBody;
  } catch {
    return failure("Invalid JSON body", 400, "invalid_json");
  }
  if (!body.modelId || typeof body.modelId !== "string") return failure("modelId is required", 400, "missing_model");

  const resolved = await resolveModel(body.modelId);
  const model = resolved?.upstream;
  if (!model) return failure(`Model "${body.modelId}" is not available for API access`, 400, "model_not_available");
  if (model.provider !== "bedrock") {
    return failure(`Model "${body.modelId}" is not a Bedrock model; use /v1/chat/completions`, 400, "model_not_available");
  }
  const admission = await checkCreditAdmission(auth.principal.userId);
  if (!admission.ok) return failure(admission.message, 402, admission.code);

  const modelInfo: ModelInfo = {
    modelId: model.modelId,
    inputPricePerMTok: model.inputPricePerMTok,
    outputPricePerMTok: model.outputPricePerMTok,
    cacheReadPricePerMTok: model.cacheReadPricePerMTok,
    cacheWrite5mPricePerMTok: model.cacheWrite5mPricePerMTok,
    cacheWrite1hPricePerMTok: model.cacheWrite1hPricePerMTok,
    managedCache: model.managedCache,
    region: model.region,
    reasoningMode: model.reasoningMode,
  };
  // The request ID is for tracing, and a client can send the same one again. The call is settled under an ID of its own.
  const settlementId = crypto.randomUUID();
  const requestId = request.headers.get("x-request-id")?.trim() || crypto.randomUUID();

  try {
    body = { ...body, modelId: model.modelId };
    // Client-controlled aliases only route the model ID; native options stay untouched.
    if (resolved?.alias && resolved.alias.reasoningSource !== "client") {
      body = endpoint === "converse" || endpoint === "converse-stream"
        ? applyAliasConverse(body as ConverseCommandInput, model, resolved.alias) as ProxyBody
        : { ...body, body: applyAliasInvoke(body.body, model, resolved.alias) };
    }
    const client = await getBedrockClient(model.region);
    switch (endpoint) {
      case "converse": return await handleConverse(body, modelInfo, auth.principal, requestId, settlementId, client);
      case "converse-stream": return await handleConverseStream(body, modelInfo, auth.principal, requestId, settlementId, client, request.signal);
      case "invoke": return await handleInvoke(body, modelInfo, auth.principal, requestId, settlementId, client);
      case "invoke-stream": return await handleInvokeStream(body, modelInfo, auth.principal, requestId, settlementId, client, request.signal);
    }
  } catch (error) {
    return mapError(error, { requestId, modelId: model.modelId, endpoint });
  }
}

async function handleConverse(body: ProxyBody, model: ModelInfo, principal: ProxyPrincipal, requestId: string, settlementId: string, client: BedrockRuntimeClient): Promise<Response> {
  const { modelId, ...rest } = body;
  let input = { modelId, ...rest } as ConverseCommandInput;
  if (model.managedCache) input = addConverseCachePoints(input);
  const output = await client.send(new ConverseCommand(input));
  const cache = extractConverseCacheUsage(output.usage);
  await settle({
    principal, endpoint: "converse", requestId, settlementId, model, cache,
    inputTokens: output.usage?.inputTokens ?? 0,
    outputTokens: output.usage?.outputTokens ?? 0,
    refusal: bedrockRefusal(output.stopReason, output.additionalModelResponseFields),
    hasOutput: (output.output?.message?.content ?? []).some(isOutput),
  });
  return Response.json(output, { headers: { "x-request-id": requestId } });
}

async function handleInvoke(body: ProxyBody, model: ModelInfo, principal: ProxyPrincipal, requestId: string, settlementId: string, client: BedrockRuntimeClient): Promise<Response> {
  const { modelId, body: requestBody, ...rest } = body;
  const transformed = model.managedCache && requestBody && typeof requestBody === "object"
    ? addInvokeCacheControl(requestBody as AnthropicInvokeBody)
    : requestBody;
  const requestBytes = bodyBytes(transformed);
  const output = await client.send(new InvokeModelCommand({ modelId, body: requestBytes, ...rest }));
  const responseBytes = output.body ?? new Uint8Array();
  const responseText = new TextDecoder().decode(responseBytes);
  let inputTokens = Math.ceil(requestBytes.length / 4);
  let outputTokens = Math.ceil(responseText.length / 4);
  let cache = emptyCacheUsage();
  let refusal: Refusal | null = null;
  let hasOutput = true;
  try {
    const parsed = JSON.parse(responseText) as { content?: unknown; stop_reason?: string; usage?: { input_tokens?: number; output_tokens?: number } };
    inputTokens = parsed.usage?.input_tokens ?? inputTokens;
    outputTokens = parsed.usage?.output_tokens ?? outputTokens;
    cache = extractInvokeCacheUsage(parsed);
    refusal = bedrockRefusal(parsed.stop_reason, parsed);
    hasOutput = !Array.isArray(parsed.content) || parsed.content.some(isOutput);
  } catch {
    // Non-JSON provider responses retain the historical byte-based estimate.
  }
  await settle({ principal, endpoint: "invoke", requestId, settlementId, model, inputTokens, outputTokens, cache, refusal, hasOutput });
  return new Response(responseBytes, {
    headers: {
      "content-type": output.contentType ?? "application/json",
      "x-request-id": requestId,
    },
  });
}

/** An event of Claude's own stream, as InvokeModelWithResponseStream returns it. */
type ClaudeStreamEvent = AnthropicStreamEvent & { content_block?: unknown; delta?: { stop_reason?: string } };

type StreamState = {
  inputTokens: number;
  outputTokens: number;
  cache: CacheUsage;
  hasUsage: boolean;
  refusal: Refusal | null;
  hasOutput: boolean;
  completed: boolean;
  unexpectedError: boolean;
  canceled: boolean;
};

function streamResponse(params: {
  source: AsyncIterable<unknown>;
  signal: AbortSignal;
  abort: AbortController;
  contentType: string;
  serialize: (event: unknown, state: StreamState) => Uint8Array | null;
  onFinish: (state: StreamState) => Promise<void>;
  requestId: string;
}): Response {
  const state: StreamState = { inputTokens: 0, outputTokens: 0, cache: emptyCacheUsage(), hasUsage: false, refusal: null, hasOutput: false, completed: false, unexpectedError: false, canceled: false };
  let iterator: AsyncIterator<unknown> | null = null;
  const cancel = (reason: unknown) => {
    if (state.canceled) return;
    state.canceled = true;
    if (!params.abort.signal.aborted) params.abort.abort(reason);
    if (iterator?.return) void iterator.return();
  };
  const onAbort = () => cancel(new Error("Client request aborted"));
  if (params.signal.aborted) onAbort(); else params.signal.addEventListener("abort", onAbort);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (value: Uint8Array) => {
        if (state.canceled) return false;
        try { controller.enqueue(value); return true; }
        catch (error) { if (isControllerClosedError(error)) { cancel(error); return false; } throw error; }
      };
      try {
        iterator = params.source[Symbol.asyncIterator]();
        while (!state.canceled) {
          const next = await iterator.next();
          if (next.done) { state.completed = true; break; }
          const bytes = params.serialize(next.value, state);
          if (bytes && !safeEnqueue(bytes)) break;
        }
      } catch (error) {
        if (!state.canceled && !isControllerClosedError(error)) {
          state.unexpectedError = true;
          try { controller.error(error); } catch { /* downstream is already closed */ }
        }
      } finally {
        params.signal.removeEventListener("abort", onAbort);
        try { await params.onFinish(state); } catch (error) { console.error("Bedrock stream settlement failed", error); }
        if (!state.unexpectedError && !state.canceled) {
          try { controller.close(); } catch { /* downstream is already closed */ }
        }
      }
    },
    cancel,
  });
  return new Response(stream, {
    headers: {
      "content-type": params.contentType,
      "cache-control": "no-cache",
      "x-request-id": params.requestId,
    },
  });
}

async function handleConverseStream(body: ProxyBody, model: ModelInfo, principal: ProxyPrincipal, requestId: string, settlementId: string, client: BedrockRuntimeClient, signal: AbortSignal): Promise<Response> {
  const { modelId, ...rest } = body;
  let input = { modelId, ...rest } as ConverseCommandInput;
  if (model.managedCache) input = addConverseCachePoints(input);
  const abort = new AbortController();
  const output = await client.send(new ConverseStreamCommand(input), { abortSignal: abort.signal });
  if (!output.stream) return failure("No stream in response", 500, "no_stream");
  const encoder = new TextEncoder();
  return streamResponse({
    source: output.stream as AsyncIterable<ConverseStreamOutput>, signal, abort, requestId,
    contentType: "application/x-ndjson",
    serialize(event, state) {
      const value = event as ConverseStreamOutput;
      if (isOutput(value.contentBlockStart?.start) || isOutput(value.contentBlockDelta?.delta)) state.hasOutput = true;
      if (value.messageStop) state.refusal = bedrockRefusal(value.messageStop.stopReason, value.messageStop.additionalModelResponseFields);
      if (value.metadata?.usage) {
        state.inputTokens = value.metadata.usage.inputTokens ?? state.inputTokens;
        state.outputTokens = value.metadata.usage.outputTokens ?? state.outputTokens;
        state.cache = extractStreamingCacheUsage(value.metadata);
        state.hasUsage = true;
      }
      return encoder.encode(`${JSON.stringify(value)}\n`);
    },
    async onFinish(state) {
      if (!state.unexpectedError && (state.completed || (state.canceled && state.hasUsage))) {
        await settle({ principal, endpoint: "converse-stream", requestId, settlementId, model, ...state });
      }
    },
  });
}

async function handleInvokeStream(body: ProxyBody, model: ModelInfo, principal: ProxyPrincipal, requestId: string, settlementId: string, client: BedrockRuntimeClient, signal: AbortSignal): Promise<Response> {
  const { modelId, body: requestBody, ...rest } = body;
  const transformed = model.managedCache && requestBody && typeof requestBody === "object"
    ? addInvokeCacheControl(requestBody as AnthropicInvokeBody)
    : requestBody;
  const requestBytes = bodyBytes(transformed);
  const abort = new AbortController();
  const output = await client.send(new InvokeModelWithResponseStreamCommand({ modelId, body: requestBytes, ...rest }), { abortSignal: abort.signal });
  if (!output.body) return failure("No stream in response", 500, "no_stream");
  let streamedBytes = 0;
  return streamResponse({
    source: output.body as AsyncIterable<unknown>, signal, abort, requestId,
    contentType: "application/octet-stream",
    serialize(event, state) {
      const bytes = (event as { chunk?: { bytes?: Uint8Array } }).chunk?.bytes;
      if (!bytes) return null;
      streamedBytes += bytes.length;
      try {
        const event = JSON.parse(new TextDecoder().decode(bytes)) as ClaudeStreamEvent;
        const usage = extractInvokeStreamingCacheUsage(event);
        if (usage) {
          state.hasUsage = true;
          if (usage.inputTokens > 0) state.inputTokens = usage.inputTokens;
          state.outputTokens = usage.outputTokens;
          state.cache = mergeCacheUsage(state.cache, usage.cacheUsage);
        }
        if (isOutput(event.content_block) || (event.type === "content_block_delta" && isOutput(event.delta))) state.hasOutput = true;
        if (event.type === "message_delta") state.refusal = bedrockRefusal(event.delta?.stop_reason, event);
      } catch {
        // Individual event payloads need not be complete JSON documents.
      }
      return bytes;
    },
    async onFinish(state) {
      // Estimate from the sizes only without any usage: a reported 0 is a count, as for a refusal.
      if (state.completed && !state.hasUsage) {
        state.inputTokens = Math.ceil(requestBytes.length / 4);
        state.outputTokens = Math.ceil(streamedBytes / 4);
      }
      if (!state.unexpectedError && (state.completed || (state.canceled && state.hasUsage))) {
        await settle({ principal, endpoint: "invoke-stream", requestId, settlementId, model, ...state });
      }
    },
  });
}
