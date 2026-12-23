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
import type { CreditSettlement } from "./credit-settlement";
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
import { callLimit, trackCall } from "./provider-calls";
import { clientStream } from "./stream-utils";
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

/** One request to a native endpoint. */
type Call = {
  principal: ProxyPrincipal;
  endpoint: BedrockProxyEndpoint;
  requestId: string;
  /** The gateway's own ID of the call, to settle it under. */
  settlementId: string;
  model: ModelInfo;
  /** Aborted when the client leaves. That ends neither the call nor its charge. */
  signal: AbortSignal;
};

/** What an answer has reported. */
type Reported = {
  inputTokens: number;
  outputTokens: number;
  cache: CacheUsage;
  refusal: Refusal | null;
  /** Whether the model generated anything: a refusal before any output can be free. */
  hasOutput: boolean;
};

const describeCall = (call: Pick<Call, "requestId" | "model" | "endpoint">) => `request=${call.requestId} model=${call.model.modelId} endpoint=${call.endpoint}`;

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

async function settle(call: Call, reported: Reported): Promise<CreditSettlement> {
  const { model, principal, endpoint } = call;
  const { inputTokens, outputTokens, cache } = reported;
  const unbilled = unbilledRefusal({ ...reported, model });
  const breakdown = unbilled ? NO_COST : cost(model, inputTokens, outputTokens, cache);
  return deductCredits({
    userId: principal.userId,
    amount: breakdown.total,
    type: "api",
    description: withNote(unbilled, `Bedrock ${endpoint} call to ${model.modelId}`),
    settlementId: call.settlementId,
    requestId: call.requestId,
    apiKeyId: principal.credentialType === "api_key" ? principal.credentialId : undefined,
    source: "api",
    modelId: model.modelId,
    inputTokens,
    outputTokens,
    cacheReadTokens: cache.cacheReadTokens,
    cacheWrite5mTokens: cache.cacheWrite5mTokens,
    cacheWrite1hTokens: cache.cacheWrite1hTokens,
    inputCost: breakdown.inputCost,
    outputCost: breakdown.outputCost,
    cacheReadCost: breakdown.cacheReadCost,
    cacheWrite5mCost: breakdown.cacheWrite5mCost,
    cacheWrite1hCost: breakdown.cacheWrite1hCost,
  });
}

/** Log what the answer of a client that left cost, which the client itself can't see. */
function logWithoutClient(call: Call, reported: Reported, settlement: CreditSettlement): void {
  console.log(`[Bedrock Proxy] Complete: ${describeCall(call)} input=${reported.inputTokens} output=${reported.outputTokens} actualCost=${settlement.actualCost.toFixed(6)} charged=${settlement.creditsCharged.toFixed(6)} balanceAfter=${settlement.balanceAfter.toFixed(6)} client=left`);
}

export function handleBedrockProxy(request: Request, endpoint: BedrockProxyEndpoint): Promise<Response> {
  return trackCall(answerNativeRequest(request, endpoint));
}

async function answerNativeRequest(request: Request, endpoint: BedrockProxyEndpoint): Promise<Response> {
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
  const call: Call = { principal: auth.principal, endpoint, requestId, settlementId, model: modelInfo, signal: request.signal };

  try {
    body = { ...body, modelId: model.modelId };
    // Client-controlled aliases only route the model ID; native options stay untouched.
    if (resolved?.alias && resolved.alias.reasoningSource !== "client") {
      body = endpoint === "converse" || endpoint === "converse-stream"
        ? applyAliasConverse(body as ConverseCommandInput, model, resolved.alias) as ProxyBody
        : { ...body, body: applyAliasInvoke(body.body, model, resolved.alias) };
    }
    const client = await getBedrockClient(model.region);
    // From here on the answer is read to its end and charged, so this is the last moment at which a client that left costs nothing.
    if (request.signal.aborted) {
      console.info(`[Bedrock Proxy] Client left before the request was sent: ${describeCall(call)}`);
      return failure("Client request aborted", 400, "request_aborted");
    }
    switch (endpoint) {
      case "converse": return await handleConverse(body, call, client);
      case "converse-stream": return await handleConverseStream(body, call, client);
      case "invoke": return await handleInvoke(body, call, client);
      case "invoke-stream": return await handleInvokeStream(body, call, client);
    }
  } catch (error) {
    return mapError(error, { requestId, modelId: model.modelId, endpoint });
  }
}

async function handleConverse(body: ProxyBody, call: Call, client: BedrockRuntimeClient): Promise<Response> {
  const { modelId, ...rest } = body;
  let input = { modelId, ...rest } as ConverseCommandInput;
  if (call.model.managedCache) input = addConverseCachePoints(input);
  const output = await client.send(new ConverseCommand(input), { abortSignal: callLimit() });
  const reported: Reported = {
    inputTokens: output.usage?.inputTokens ?? 0,
    outputTokens: output.usage?.outputTokens ?? 0,
    cache: extractConverseCacheUsage(output.usage),
    refusal: bedrockRefusal(output.stopReason, output.additionalModelResponseFields),
    hasOutput: (output.output?.message?.content ?? []).some(isOutput),
  };
  const settlement = await settle(call, reported);
  if (call.signal.aborted) logWithoutClient(call, reported, settlement);
  return Response.json(output, { headers: { "x-request-id": call.requestId } });
}

async function handleInvoke(body: ProxyBody, call: Call, client: BedrockRuntimeClient): Promise<Response> {
  const { modelId, body: requestBody, ...rest } = body;
  const transformed = call.model.managedCache && requestBody && typeof requestBody === "object"
    ? addInvokeCacheControl(requestBody as AnthropicInvokeBody)
    : requestBody;
  const requestBytes = bodyBytes(transformed);
  const output = await client.send(new InvokeModelCommand({ modelId, body: requestBytes, ...rest }), { abortSignal: callLimit() });
  const responseBytes = output.body ?? new Uint8Array();
  const responseText = new TextDecoder().decode(responseBytes);
  const reported: Reported = {
    inputTokens: Math.ceil(requestBytes.length / 4),
    outputTokens: Math.ceil(responseText.length / 4),
    cache: emptyCacheUsage(),
    refusal: null,
    hasOutput: true,
  };
  try {
    const parsed = JSON.parse(responseText) as { content?: unknown; stop_reason?: string; usage?: { input_tokens?: number; output_tokens?: number } };
    reported.inputTokens = parsed.usage?.input_tokens ?? reported.inputTokens;
    reported.outputTokens = parsed.usage?.output_tokens ?? reported.outputTokens;
    reported.cache = extractInvokeCacheUsage(parsed);
    reported.refusal = bedrockRefusal(parsed.stop_reason, parsed);
    reported.hasOutput = !Array.isArray(parsed.content) || parsed.content.some(isOutput);
  } catch {
    // Non-JSON provider responses retain the historical byte-based estimate.
  }
  const settlement = await settle(call, reported);
  if (call.signal.aborted) logWithoutClient(call, reported, settlement);
  return new Response(responseBytes, {
    headers: {
      "content-type": output.contentType ?? "application/json",
      "x-request-id": call.requestId,
    },
  });
}

/** An event of Claude's own stream, as InvokeModelWithResponseStream returns it. */
type ClaudeStreamEvent = AnthropicStreamEvent & { content_block?: unknown; delta?: { stop_reason?: string } };

type StreamState = Reported & {
  hasUsage: boolean;
  /** Whether the stream's last event was read, so that the answer is whole. */
  ended: boolean;
};

/**
 * Stream Bedrock's events to the client in their native form. They are read to
 * the end whether or not the client stays, because Bedrock reports the usage
 * only then. What a client that left doesn't get is discarded.
 */
async function streamResponse(call: Call, params: {
  /** Send the request. Bedrock's client returns the stream only with its first event, which a client can leave before. */
  send: () => Promise<AsyncIterable<unknown> | undefined>;
  contentType: string;
  /** Note what an event reports. */
  read: (event: unknown, state: StreamState) => void;
  /** The event as the client gets it. */
  bytes: (event: unknown) => Uint8Array | undefined;
  /** Complete what the stream reported, before it is settled. */
  finish?: (state: StreamState) => void;
}): Promise<Response> {
  const startedAt = performance.now();
  const client = clientStream(call.signal, () => {
    console.info(`[Bedrock Proxy] Client left, reading the answer to its end: ${describeCall(call)} after=${Math.round(performance.now() - startedAt)}ms`);
  });
  const events = await params.send().catch((error) => {
    client.close();
    throw error;
  });
  if (!events) {
    client.close();
    return failure("No stream in response", 500, "no_stream");
  }

  const readAnswer = async (): Promise<void> => {
    const state: StreamState = { inputTokens: 0, outputTokens: 0, cache: emptyCacheUsage(), hasUsage: false, refusal: null, hasOutput: false, ended: false };
    try {
      for await (const event of events) {
        params.read(event, state);
        const bytes = client.left ? undefined : params.bytes(event);
        if (bytes) client.send(bytes);
      }
    } catch (error) {
      if (!state.ended) {
        console.error(`[Bedrock Proxy] Stream failed: ${describeCall(call)} error=${describeError(error)}`);
        client.fail(error);
        return;
      }
      // An error after the last event is the end of the stream: the answer is whole.
      console.warn(`[Bedrock Proxy] Stream failed after its last event, response kept: ${describeCall(call)} error=${describeError(error)}`);
    }
    params.finish?.(state);
    try {
      const settlement = await settle(call, state);
      if (client.left) logWithoutClient(call, state, settlement);
    } catch (error) {
      console.error("Bedrock stream settlement failed", error);
    }
    client.close();
  };
  trackCall(readAnswer()).catch((error) => {
    console.error(`[Bedrock Proxy] Stream failed: ${describeCall(call)}`, error);
    client.fail(error);
  });

  return new Response(client.body, {
    headers: {
      "content-type": params.contentType,
      "cache-control": "no-cache",
      "x-request-id": call.requestId,
    },
  });
}

async function handleConverseStream(body: ProxyBody, call: Call, client: BedrockRuntimeClient): Promise<Response> {
  const { modelId, ...rest } = body;
  let input = { modelId, ...rest } as ConverseCommandInput;
  if (call.model.managedCache) input = addConverseCachePoints(input);
  const encoder = new TextEncoder();
  return streamResponse(call, {
    send: async () => (await client.send(new ConverseStreamCommand(input), { abortSignal: callLimit() })).stream,
    contentType: "application/x-ndjson",
    read(event, state) {
      const value = event as ConverseStreamOutput;
      if (isOutput(value.contentBlockStart?.start) || isOutput(value.contentBlockDelta?.delta)) state.hasOutput = true;
      if (value.messageStop) {
        state.refusal = bedrockRefusal(value.messageStop.stopReason, value.messageStop.additionalModelResponseFields);
        state.ended = true;
      }
      if (value.metadata?.usage) {
        state.inputTokens = value.metadata.usage.inputTokens ?? state.inputTokens;
        state.outputTokens = value.metadata.usage.outputTokens ?? state.outputTokens;
        state.cache = extractStreamingCacheUsage(value.metadata);
        state.hasUsage = true;
      }
    },
    bytes: (event) => encoder.encode(`${JSON.stringify(event)}\n`),
  });
}

async function handleInvokeStream(body: ProxyBody, call: Call, client: BedrockRuntimeClient): Promise<Response> {
  const { modelId, body: requestBody, ...rest } = body;
  const transformed = call.model.managedCache && requestBody && typeof requestBody === "object"
    ? addInvokeCacheControl(requestBody as AnthropicInvokeBody)
    : requestBody;
  const requestBytes = bodyBytes(transformed);
  const chunkBytes = (event: unknown) => (event as { chunk?: { bytes?: Uint8Array } }).chunk?.bytes;
  let streamedBytes = 0;
  return streamResponse(call, {
    send: async () => (await client.send(new InvokeModelWithResponseStreamCommand({ modelId, body: requestBytes, ...rest }), { abortSignal: callLimit() })).body,
    contentType: "application/octet-stream",
    read(chunk, state) {
      const bytes = chunkBytes(chunk);
      if (!bytes) return;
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
        // Bedrock adds its metrics to the last event of every model.
        if (event.type === "message_stop" || "amazon-bedrock-invocationMetrics" in event) state.ended = true;
      } catch {
        // Individual event payloads need not be complete JSON documents.
      }
    },
    bytes: chunkBytes,
    finish(state) {
      // Estimate from the sizes only without any usage: a reported 0 is a count, as for a refusal.
      if (state.hasUsage) return;
      state.inputTokens = Math.ceil(requestBytes.length / 4);
      state.outputTokens = Math.ceil(streamedBytes / 4);
    },
  });
}
