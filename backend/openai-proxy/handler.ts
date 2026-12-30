/**
 * OpenAI-compatible Chat Completions API handler
 * 
 * Translates OpenAI format to AWS Bedrock Converse API and back, or sends
 * Vertex AI models to Vertex's OpenAI-compatible endpoint (see vertex.ts).
 */
import {
  ConverseCommand,
  ConverseStreamCommand,
} from "@aws-sdk/client-bedrock-runtime";
import type {
  BedrockRuntimeClient,
  ConverseCommandInput,
  ConverseCommandOutput,
  ConverseStreamCommandOutput,
  ConverseStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { resolveModel } from "../model-catalog";
import { applyAliasConverse } from "../alias-reasoning";
import {
  authenticateApiKeyPrincipal,
  authenticateSessionPrincipal,
  requireProxyScope,
  type ProxyPrincipal,
} from "../proxy-auth";
import { deductCredits, calculateCostBreakdown, checkCreditAdmission, NO_COST } from "../credit-service";
import { getRemoteImageUrlsEnabled } from "../config-service";
import { isClaude4OrLater, isReasoningEffort, resolveReasoningProfile } from "@/shared/reasoning";
import { transformRequest } from "./transform/request";
import { transformResponse } from "./transform/response";
import { bedrockRefusal, finishChoices, isOutput, unbilledRefusal, withNote, withStopDetails, type Refusal } from "./transform/refusal";
import { transformUsage, settledUsage } from "./transform/usage";
import { applyReasoning, ReasoningConfigError } from "./transform/reasoning";
import { captureConverseReasoning, isReplayRejection, StreamingReasoningCapture } from "./transform/reasoning-replay";
import {
  noteReplayRejection,
  prepareReasoningReplay,
  reportInputTransformations,
  storeReasoning,
  type ReasoningReplay,
} from "./reasoning-replay";
import { collectRemoteImageUrls, RequestValidationError, validateChatCompletionRequest } from "./transform/validate";
import { ImageInputError, type ResolvedImage } from "./images";
import { fetchRemoteImages } from "./remote-image";
import { addConverseCachePoints } from "./transform/cache-converse";
import { extractConverseCacheUsage, extractStreamingCacheUsage, emptyCacheUsage } from "./transform/cache-usage";
import type { CacheUsage } from "./transform/cache-usage";
import type { OpenAIChatCompletionChunk, OpenAIDeltaMessage, OpenAIToolCallDelta, OpenAIChatCompletionRequest, OpenAIError, OpenAIErrorType } from "./transform/types";
import { generateChatCompletionId, unixTimestamp, mapStopReason } from "./transform/utils";
import { getBedrockClient } from "../bedrock";
import { callLimit, trackCall } from "../provider-calls";
import { clientStream } from "../stream-utils";
import { clientLeftResponse, errorResponse, logAbnormalStopReason, logUpstreamError, playgroundCreditUsage, STREAM_INTERRUPTED_MESSAGE, type MappedUpstreamError } from "./responses";
import { handleVertexChatCompletion } from "./vertex";
import {
  describeError,
  isUnreadableUpstreamResponse,
  isUpstreamAnswer,
  isUpstreamConnectionError,
  isUpstreamGatewayStatus,
  UPSTREAM_UNAVAILABLE_MESSAGE,
  upstreamMessage,
} from "../upstream-errors";

interface ModelInfo {
  modelId: string;
  inputPricePerMTok: number;
  outputPricePerMTok: number;
  cacheReadPricePerMTok: number | null;
  cacheWrite5mPricePerMTok: number | null;
  cacheWrite1hPricePerMTok: number | null;
  managedCache: boolean;
  region: string | null;
  reasoningMode: string | null;
}

/** The Bedrock request to send, and what to send instead if Bedrock rejects replayed reasoning. */
interface BedrockAttempt {
  request: ConverseCommandInput;
  /** The request without replayed reasoning or binding controls; null when it is the same. */
  fallback: ConverseCommandInput | null;
  replay: ReasoningReplay | null;
}

/**
 * Send a request, and send its fallback once if Bedrock rejects what reasoning
 * replay added, unless the client has left: a rejected request has no answer to
 * read. Returns whether the replayed request was the one that succeeded.
 */
async function sendWithReplayFallback<T>(attempt: BedrockAttempt, send: (input: ConverseCommandInput) => Promise<T>, client: AbortSignal): Promise<{ response: T; replayUsed: boolean }> {
  try {
    return { response: await send(attempt.request), replayUsed: true };
  } catch (error) {
    if (client.aborted || !attempt.fallback || !attempt.replay || !isReplayRejection(error)) throw error;
    noteReplayRejection(attempt.replay, error);
    return { response: await send(attempt.fallback), replayUsed: false };
  }
}

/** The OpenAI status, type and code of each Bedrock exception a client can act on. */
const BEDROCK_ERRORS = new Map<string, { status: number; type: OpenAIErrorType; code: string }>([
  ["AccessDeniedException", { status: 403, type: "permission_error", code: "access_denied" }],
  ["ThrottlingException", { status: 429, type: "rate_limit_error", code: "rate_limit_exceeded" }],
  ["ResourceNotFoundException", { status: 404, type: "not_found_error", code: "model_not_found" }],
  ["ValidationException", { status: 400, type: "invalid_request_error", code: "invalid_request" }],
  ["ModelTimeoutException", { status: 408, type: "timeout_error", code: "timeout" }],
  ["ServiceUnavailableException", { status: 503, type: "server_error", code: "service_unavailable" }],
]);

/**
 * Map a failed upstream call to the error a client gets. Bedrock's exceptions
 * keep their message. A connection that could not be opened or broke, a
 * response cut off mid-body, and a 502/503/504 from in front of the upstream
 * become 503 service_unavailable with a neutral message: their own messages
 * name the upstream's address. The gateway's own failures keep their details
 * in the log.
 */
function mapUpstreamError(error: unknown): MappedUpstreamError {
  const name = error instanceof Error ? error.name : "";
  if (name === "ProviderNotConfiguredError") {
    return { status: 503, type: "server_error", code: "provider_not_configured", message: "AWS Bedrock is not configured", kind: "provider" };
  }
  const known = BEDROCK_ERRORS.get(name);
  if (known) return { ...known, message: upstreamMessage(error) ?? name, kind: "provider" };
  if (isUpstreamConnectionError(error) || isUnreadableUpstreamResponse(error) || isUpstreamGatewayStatus(error)) {
    return { status: 503, type: "server_error", code: "service_unavailable", message: UPSTREAM_UNAVAILABLE_MESSAGE, kind: "unavailable" };
  }
  if (isUpstreamAnswer(error)) {
    return { status: 500, type: "server_error", code: "internal_error", message: upstreamMessage(error) ?? (name || "Internal server error"), kind: "provider" };
  }
  return { status: 500, type: "server_error", code: "internal_error", message: "Internal server error", kind: "unexpected" };
}

/**
 * The upstream's own message for an error it sent: an exception event of the
 * stream, which the SDK throws as the event's bare structure, or an answer.
 */
function upstreamExceptionMessage(error: unknown): string | undefined {
  const fromEvent = !(error instanceof Error) && error !== null && typeof error === "object";
  return fromEvent || isUpstreamAnswer(error) ? upstreamMessage(error) : undefined;
}

/**
 * The error event that ends a stream the upstream cut off before messageStop:
 * its connection broke or its stream ended (no error), it sent an exception,
 * or handling its events failed.
 */
function streamFailureError(error: unknown): OpenAIError["error"] {
  if (error === undefined || isUpstreamConnectionError(error) || isUnreadableUpstreamResponse(error)) {
    return { message: STREAM_INTERRUPTED_MESSAGE, type: "server_error", code: "stream_interrupted", param: null };
  }
  const known = BEDROCK_ERRORS.get(error instanceof Error ? error.name : "");
  if (known) return { message: upstreamMessage(error) ?? STREAM_INTERRUPTED_MESSAGE, type: known.type, code: known.code, param: null };
  const message = upstreamExceptionMessage(error);
  if (message) return { message, type: "server_error", code: "upstream_error", param: null };
  return { message: "The response failed before it was complete", type: "server_error", code: "internal_error", param: null };
}

/**
 * Handle OpenAI-compatible /v1/chat/completions requests
 */
export function handleOpenAIProxy(request: Request, authMode: "api_key" | "session" = "api_key"): Promise<Response> {
  return trackCall(answerChatCompletion(request, authMode));
}

async function answerChatCompletion(request: Request, authMode: "api_key" | "session"): Promise<Response> {
  // 1. Authenticate to the shared proxy-principal boundary and enforce endpoint scope.
  const authResult = requireProxyScope(
    authMode === "session"
      ? await authenticateSessionPrincipal(request)
      : await authenticateApiKeyPrincipal(request),
    "ai.invoke",
  );
  if (!authResult.ok) {
    return errorResponse(
      authResult.message,
      authResult.status === 401 ? "authentication_error" : "permission_error",
      authResult.status,
      authResult.code,
    );
  }

  const principal: ProxyPrincipal = authResult.principal;
  const { userId } = principal;

  // 2. Credential and user state are enforced by the principal authenticator.
  // Parse, validate, and normalize the OpenAI request body.
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", "invalid_request_error", 400, "invalid_json");
  }
  let body: OpenAIChatCompletionRequest;
  try {
    body = validateChatCompletionRequest(rawBody);
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return errorResponse(error.message, "invalid_request_error", 400, error.code, error.param);
    }
    throw error;
  }

  // 3. Resolve a direct model, configured alias, or app tier to an enabled upstream.
  const resolved = await resolveModel(body.model);
  const model = resolved?.upstream;
  if (!model) {
    return errorResponse(
      `Model "${body.model}" is not available for API access`,
      "invalid_request_error",
      400,
      "model_not_available"
    );
  }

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

  // 4. Check the user has a positive credit balance and is under any monthly spend limit
  const admission = await checkCreditAdmission(userId);
  if (!admission.ok) {
    return errorResponse(admission.message, "invalid_request_error", 402, admission.code);
  }

  // The request ID is for tracing, and a client can send the same one again. The call is settled under an ID of its own.
  const settlementId = crypto.randomUUID();
  const suppliedRequestId = request.headers.get("x-request-id")?.trim();
  const requestId = suppliedRequestId && /^[A-Za-z0-9._:-]{1,128}$/.test(suppliedRequestId)
    ? suppliedRequestId
    : generateChatCompletionId();
  const imageCount = body.messages.reduce((total, message) => total + (
    (message.role === "user" || message.role === "tool") && Array.isArray(message.content)
      ? message.content.filter((part) => part.type === "image_url").length
      : 0
  ), 0);
  console.log(`[OpenAI Proxy] request=${requestId} user=${userId.slice(0, 8)} model=${body.model} stream=${body.stream === true} messages=${body.messages.length} tools=${body.tools?.length ?? 0} images=${imageCount} reasoning_effort=${body.reasoning_effort ?? "default"}`);

  // 5. Enforce the configured output limit, resolve images, and transform to Bedrock format.
  if (body.max_tokens !== undefined && body.max_tokens > model.maxOutputTokens) {
    return errorResponse(
      `max_tokens must be a positive integer no greater than ${model.maxOutputTokens}`,
      "invalid_request_error",
      400,
      "invalid_max_tokens",
      "max_tokens",
    );
  }

  let remoteImages: Map<string, ResolvedImage> | undefined;
  const remoteImageUrls = collectRemoteImageUrls(body.messages);
  if (remoteImageUrls.size > 0) {
    if (!(await getRemoteImageUrlsEnabled())) {
      return errorResponse(
        "Image URLs are disabled on this gateway; send images as base64 data URLs",
        "invalid_request_error",
        400,
        "remote_image_urls_disabled",
        remoteImageUrls.values().next().value ?? null,
      );
    }
    try {
      remoteImages = await fetchRemoteImages(remoteImageUrls, { signal: request.signal });
    } catch (error) {
      if (error instanceof ImageInputError) {
        return errorResponse(error.message, "invalid_request_error", 400, error.code, error.param ?? null);
      }
      if (request.signal.aborted) {
        return errorResponse("Client request aborted", "invalid_request_error", 400, "request_aborted");
      }
      throw error;
    }
  }

  // Vertex AI models take OpenAI's format; their path builds, sends and bills the request.
  if (model.provider === "vertex") {
    try {
      return await handleVertexChatCompletion({ body, model, alias: resolved.alias, principal, requestId, settlementId, remoteImages, signal: request.signal });
    } catch (error) {
      if (error instanceof ImageInputError) {
        return errorResponse(error.message, "invalid_request_error", 400, error.code, error.param ?? null);
      }
      throw error;
    }
  }

  let bedrockRequest: ReturnType<typeof transformRequest>;
  try {
    bedrockRequest = transformRequest({
      ...body,
      model: model.modelId,
      max_tokens: body.max_tokens ?? model.maxOutputTokens,
    }, { remoteImages, claudeToolChoice: isClaude4OrLater(model) });
  } catch (error) {
    if (error instanceof ImageInputError) {
      return errorResponse(error.message, "invalid_request_error", 400, error.code, error.param ?? null);
    }
    throw error;
  }

  // Only alias-controlled policies override requests; client aliases behave like direct models.
  const pinnedAlias = resolved?.alias?.reasoningSource !== "client" ? resolved?.alias : undefined;
  const reasoningEffort = body.reasoning_effort
    ?? (isReasoningEffort(model.defaultReasoningEffort) ? model.defaultReasoningEffort : undefined);
  if (pinnedAlias || (model.thinking && reasoningEffort)) {
    try {
      if (pinnedAlias) {
        bedrockRequest = applyAliasConverse(bedrockRequest, model, pinnedAlias);
      } else {
        bedrockRequest = applyReasoning(bedrockRequest, {
          profile: resolveReasoningProfile(model.modelId, model.reasoningMode),
          effort: reasoningEffort!,
          maxOutputTokens: model.maxOutputTokens,
        }).request;
      }
    } catch (error) {
      if (error instanceof ReasoningConfigError) {
        return errorResponse(error.message, "invalid_request_error", 400, error.code, "reasoning_effort");
      }
      throw error;
    }
  }

  // 6. Ask Bedrock to say why, if Claude refuses, and send Claude's earlier
  // reasoning back in the turns that produced it.
  bedrockRequest = withStopDetails(bedrockRequest, model);
  const replay = await prepareReasoningReplay({ request: bedrockRequest, model, userId, requestId });
  let attempt: BedrockAttempt = { request: replay?.request ?? bedrockRequest, fallback: replay?.fallback ?? null, replay };

  // 7. Apply managed cache points if enabled
  if (modelInfo.managedCache) {
    attempt = {
      ...attempt,
      request: addConverseCachePoints(attempt.request),
      fallback: attempt.fallback && addConverseCachePoints(attempt.fallback),
    };
  }

  try {
    // Create region-specific Bedrock client lazily inside the mapped error boundary.
    const bedrockClient = await getBedrockClient(modelInfo.region);
    // From here on the answer is read to its end and charged, so this is the last moment at which a client that left costs nothing.
    if (request.signal.aborted) return clientLeftResponse(requestId, modelInfo.modelId);
    if (body.stream === true) {
      // 8. Streaming request
      return await handleStreamingRequest(attempt, modelInfo, principal, body.model, requestId, settlementId, bedrockClient, request.signal);
    } else {
      // 9. Non-streaming request
      return await handleNonStreamingRequest(attempt, modelInfo, principal, body.model, requestId, settlementId, bedrockClient, request.signal);
    }
  } catch (error) {
    const mapped = mapUpstreamError(error);
    logUpstreamError(mapped, error, requestId, modelInfo.modelId, body.stream === true);
    return errorResponse(mapped.message, mapped.type, mapped.status, mapped.code);
  }
}

/**
 * Handle non-streaming chat completion request
 */
async function handleNonStreamingRequest(
  attempt: BedrockAttempt,
  model: ModelInfo,
  principal: ProxyPrincipal,
  requestedModel: string,
  requestId: string,
  settlementId: string,
  bedrockClient: BedrockRuntimeClient,
  requestSignal: AbortSignal
): Promise<Response> {
  const userId = principal.userId;
  const limit = callLimit();
  const { response, replayUsed } = await sendWithReplayFallback<ConverseCommandOutput>(
    attempt,
    (input) => bedrockClient.send(new ConverseCommand(input), { abortSignal: limit }),
    requestSignal,
  );

  // Extract token usage
  const inputTokens = response.usage?.inputTokens ?? 0;
  const outputTokens = response.usage?.outputTokens ?? 0;

  // Extract cache usage
  const cacheUsage = extractConverseCacheUsage(response.usage);

  const openaiResponse = transformResponse(response, requestedModel, requestId);
  const { message } = openaiResponse.choices[0]!;
  const content = response.output?.message?.content ?? [];
  const refusal = bedrockRefusal(response.stopReason, response.additionalModelResponseFields);
  logAbnormalStopReason(response.stopReason, model, requestId, false, refusal);

  // Store the reasoning before responding, so the client's next request finds it.
  // A refused turn must not be sent back, so its reasoning is not stored.
  const startsNewChain = attempt.replay !== null && reportInputTransformations(attempt.replay, response.additionalModelResponseFields);
  const storedReasoning = attempt.replay && !refusal
    ? storeReasoning(
      attempt.replay,
      () => captureConverseReasoning(content, message),
      { replayUsed, startsNewChain },
    )
    : Promise.resolve();

  if (!response.usage) {
    openaiResponse.usage.cost_details = { currency: "USD", status: "unavailable" };
    await storedReasoning;
    return Response.json(openaiResponse);
  }

  // Calculate and deduct credits with cache pricing
  const unbilled = unbilledRefusal({ refusal, model, hasOutput: content.some(isOutput), outputTokens });
  const costBreakdown = unbilled ? NO_COST : calculateCostBreakdown({
    inputTokens,
    outputTokens,
    inputPricePerMTok: model.inputPricePerMTok,
    outputPricePerMTok: model.outputPricePerMTok,
    cacheReadTokens: cacheUsage.cacheReadTokens,
    cacheWrite5mTokens: cacheUsage.cacheWrite5mTokens,
    cacheWrite1hTokens: cacheUsage.cacheWrite1hTokens,
    cacheReadPricePerMTok: model.cacheReadPricePerMTok ?? undefined,
    cacheWrite5mPricePerMTok: model.cacheWrite5mPricePerMTok ?? undefined,
    cacheWrite1hPricePerMTok: model.cacheWrite1hPricePerMTok ?? undefined,
  });

  try {
    const settlement = await deductCredits({
      userId,
      amount: costBreakdown.total,
      type: principal.credentialType === "session" ? "chat" : "api",
      description: withNote(unbilled, `Chat completion using ${model.modelId}`),
      settlementId,
      requestId,
      apiKeyId: principal.credentialType === "api_key" ? principal.credentialId : undefined,
      source: principal.credentialType === "session" ? "playground" : "api",
      modelId: model.modelId,
      inputTokens,
      outputTokens,
      cacheReadTokens: cacheUsage.cacheReadTokens,
      cacheWrite5mTokens: cacheUsage.cacheWrite5mTokens,
      cacheWrite1hTokens: cacheUsage.cacheWrite1hTokens,
      inputCost: costBreakdown.inputCost,
      outputCost: costBreakdown.outputCost,
      cacheReadCost: costBreakdown.cacheReadCost,
      cacheWrite5mCost: costBreakdown.cacheWrite5mCost,
      cacheWrite1hCost: costBreakdown.cacheWrite1hCost,
    });

    console.log(
      `[OpenAI Proxy] Complete: request=${requestId} model=${model.modelId} stop=${response.stopReason ?? "none"} input=${inputTokens} output=${outputTokens} actualCost=${costBreakdown.total.toFixed(6)} charged=${settlement.creditsCharged.toFixed(6)} balanceAfter=${settlement.balanceAfter.toFixed(6)} partial=${settlement.partiallyCharged}${requestSignal.aborted ? " client=left" : ""}`,
    );
    openaiResponse.usage = settledUsage(openaiResponse.usage, costBreakdown, settlement);
    if (principal.credentialType === "session") {
      openaiResponse.credit_usage = playgroundCreditUsage(settlement);
    }
  } catch (error) {
    // The existing playground displays transport errors, not cost_details failures.
    if (principal.credentialType === "session") throw error;
    console.error("[OpenAI Proxy] Billing settlement failed", error instanceof Error ? error.message : "unknown error");
    openaiResponse.usage.cost_details = { currency: "USD", status: "failed" };
  }
  await storedReasoning;
  return Response.json(openaiResponse);
}

/**
 * Handles a streaming OpenAI-compatible chat completion request by proxying to
 * Bedrock's ConverseStream API and transforming events to SSE chunks.
 *
 * The answer is read to its end whether or not the client stays, because
 * Bedrock reports its usage only then. What a client that left doesn't get is
 * discarded, and the call is settled like any other.
 *
 * Timeout chain (client → proxy → Bedrock):
 *   - Bun serve idleTimeout (server.ts): 255s - prevents the server from closing
 *     idle connections before Bedrock responds.
 *   - SSE heartbeat (below): sends `: heartbeat\n\n` comments every 5s to keep
 *     the connection alive through intermediate proxies and client read timeouts.
 *   - Client-side: clients (e.g. OpenCode) must set their HTTP read/idle timeout
 *     to at least 120s. Large-context requests to Claude Opus can have a
 *     time-to-first-token of 10-30s+. If the client timeout is too short, it will
 *     disconnect before Bedrock starts streaming, and pay for answers it never got.
 */
async function handleStreamingRequest(
  attempt: BedrockAttempt,
  model: ModelInfo,
  principal: ProxyPrincipal,
  requestedModel: string,
  requestId: string,
  settlementId: string,
  bedrockClient: BedrockRuntimeClient,
  requestSignal: AbortSignal
): Promise<Response> {
  const userId = principal.userId;
  const startedAt = performance.now();
  const elapsed = () => `${Math.round(performance.now() - startedAt)}ms`;
  // Bedrock's client returns the stream only with its first event, which a client can leave before.
  const client = clientStream(requestSignal, () => {
    console.info(`[OpenAI Proxy] Client left, reading the answer to its end: request=${requestId} model=${model.modelId} after=${elapsed()}`);
  });
  const limit = callLimit();
  const sendStream = (input: ConverseCommandInput): Promise<ConverseStreamCommandOutput> =>
    bedrockClient.send(new ConverseStreamCommand(input), { abortSignal: limit });
  const sent = await sendWithReplayFallback(attempt, sendStream, requestSignal).catch((error) => {
    client.close();
    throw error;
  });
  const response = sent.response;
  let replayUsed = sent.replayUsed;

  if (!response.stream) {
    client.close();
    return errorResponse("No stream in response", "server_error", 500, "no_stream");
  }

  const encoder = new TextEncoder();
  const chunkHead = { id: requestId, object: "chat.completion.chunk", created: unixTimestamp(), model: requestedModel } as const;
  // Whether any data chunk was sent; until then a rejected replay can be retried.
  let dataSent = false;
  const sendChunk = (chunk: Omit<OpenAIChatCompletionChunk, keyof typeof chunkHead>): void => {
    if (!client.left && client.send(encoder.encode(`data: ${JSON.stringify({ ...chunkHead, ...chunk })}\n\n`))) dataSent = true;
  };
  const sendDelta = (delta: OpenAIDeltaMessage): void => sendChunk({ choices: [{ index: 0, delta, finish_reason: null, logprobs: null }] });

  /** Read Bedrock's events to the end, passing them on while the client is there, then settle the call. */
  const readAnswer = async (): Promise<void> => {
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheUsage = emptyCacheUsage();
    let hasUsageMetadata = false;
    let finalUsage = transformUsage(undefined);
    let stopReason: string | undefined;
    let refusal: Refusal | null = null;
    /** Whether the model generated anything: a refusal before any output can be free. */
    let hasOutput = false;
    // Only messageStop completes a response. Bedrock's event stream also ends
    // without an error when the upstream connection drops between events.
    let complete = false;
    /** What reading the upstream threw. */
    let upstreamFailure: { error: unknown } | undefined;
    /** How many events of each type arrived, for the log of a failed stream. */
    const received = new Map<string, number>();
    let reasoningCapture = attempt.replay ? new StreamingReasoningCapture() : null;
    let storedReasoning: Promise<void> = Promise.resolve();

    // Map Bedrock contentBlockIndex to OpenAI tool_calls array index
    const blockToToolIndex = new Map<number, number>();
    let nextToolIndex = 0;

    // Send an immediate SSE comment to keep the connection alive while Bedrock
    // processes the prompt. SSE comments (lines starting with ':') are ignored
    // by compliant SSE parsers but flush the first byte to the client, preventing
    // read timeouts during Bedrock's time-to-first-token (which can be 10-30s+
    // for large contexts on models like Claude Opus).
    const heartbeatBytes = encoder.encode(": heartbeat\n\n");
    client.send(heartbeatBytes);

    // Send periodic heartbeats every 5s while waiting for Bedrock events.
    // This prevents intermediate proxies and clients from timing out on idle
    // connections during long prompt processing.
    const heartbeatInterval = setInterval(() => {
      if (!client.send(heartbeatBytes)) clearInterval(heartbeatInterval);
    }, 5_000);

    try {
      let events = response.stream![Symbol.asyncIterator]();
      while (true) {
        let next: IteratorResult<ConverseStreamOutput>;
        try {
          next = await events.next();
        } catch (error) {
          // A rejection of replayed reasoning can also arrive as the stream's
          // first event. Before any data reached the client, retry without it.
          if (dataSent || client.left || !replayUsed || !attempt.fallback || !attempt.replay || !isReplayRejection(error)) throw error;
          noteReplayRejection(attempt.replay, error);
          replayUsed = false;
          reasoningCapture = new StreamingReasoningCapture();
          const retry = await sendStream(attempt.fallback);
          if (!retry.stream) throw error;
          events = retry.stream[Symbol.asyncIterator]();
          continue;
        }
        if (next.done) break;
        const event = next.value;
        for (const type of Object.keys(event)) received.set(type, (received.get(type) ?? 0) + 1);
        if (isOutput(event.contentBlockStart?.start) || isOutput(event.contentBlockDelta?.delta)) hasOutput = true;
        // A client that misses a part of the answer can't send the turn back, so its reasoning isn't needed.
        if (client.left && (event.contentBlockStart || event.contentBlockDelta)) reasoningCapture = null;

        // Handle messageStart event
        if (event.messageStart) {
          sendDelta({ role: "assistant", content: "" });
        }

        // Handle contentBlockStart event
        if (event.contentBlockStart) {
          const start = event.contentBlockStart.start;
          const blockIndex = event.contentBlockStart.contentBlockIndex ?? 0;

          // Check if this is a toolUse start
          if (start && "toolUse" in start && start.toolUse) {
            const toolUse = start.toolUse;
            const toolIndex = nextToolIndex++;
            blockToToolIndex.set(blockIndex, toolIndex);

            const toolCallDelta: OpenAIToolCallDelta = {
              index: toolIndex,
              id: toolUse.toolUseId ?? `call_${crypto.randomUUID()}`,
              type: "function",
              function: {
                name: toolUse.name ?? "",
                arguments: "",
              },
            };
            reasoningCapture?.toolUseStart(blockIndex, toolCallDelta.id!, toolUse.name ?? "");
            sendDelta({ tool_calls: [toolCallDelta] });
          }
        }

        // Handle contentBlockDelta event
        if (event.contentBlockDelta) {
          const delta = event.contentBlockDelta.delta;
          const blockIndex = event.contentBlockDelta.contentBlockIndex ?? 0;
          reasoningCapture?.delta(blockIndex, delta);

          // Bedrock thinking-capable models can emit reasoning blocks. Keep
          // them separate from visible answer text for the model playground.
          if (delta && "reasoningContent" in delta && delta.reasoningContent) {
            const reasoning = "text" in delta.reasoningContent ? delta.reasoningContent.text : undefined;
            if (reasoning) sendDelta({ reasoning_content: reasoning });
          }

          // Handle text delta
          if (delta && "text" in delta && delta.text !== undefined) {
            sendDelta({ content: delta.text });
          }

          // Handle toolUse delta (arguments)
          if (delta && "toolUse" in delta && delta.toolUse) {
            sendDelta({ tool_calls: [{ index: blockToToolIndex.get(blockIndex) ?? 0, function: { arguments: delta.toolUse.input ?? "" } }] });
          }
        }

        // Handle messageStop event
        if (event.messageStop) {
          complete = true;
          stopReason = event.messageStop.stopReason;
          const additionalFields = event.messageStop.additionalModelResponseFields;
          refusal = bedrockRefusal(stopReason, additionalFields);
          logAbnormalStopReason(stopReason, model, requestId, true, refusal);
          // Every content block is complete: store the reasoning while the stream
          // finishes, so it is saved before the client can send its next request.
          // A refused turn must not be sent back, so its reasoning is not stored.
          if (attempt.replay && reasoningCapture) {
            const capture = reasoningCapture;
            const startsNewChain = reportInputTransformations(attempt.replay, additionalFields);
            if (!refusal) storedReasoning = storeReasoning(attempt.replay, () => capture.finish(), { replayUsed, startsNewChain });
            reasoningCapture = null;
          }

          for (const choice of finishChoices(mapStopReason(stopReason), refusal)) sendChunk({ choices: [choice] });
        }

        // Handle metadata event (contains usage info)
        if (event.metadata?.usage) {
          inputTokens = event.metadata.usage.inputTokens ?? 0;
          outputTokens = event.metadata.usage.outputTokens ?? 0;
          cacheUsage = extractStreamingCacheUsage(event.metadata);
          hasUsageMetadata = true;
          finalUsage = transformUsage(event.metadata.usage);
          sendChunk({ choices: [], usage: finalUsage });
        }
      }
    } catch (error) {
      upstreamFailure = { error };
    } finally {
      clearInterval(heartbeatInterval);
    }

    // A response is complete once messageStop arrived, whatever happens after it;
    // a stream that ends or fails before then was cut off by the upstream.
    if (complete) {
      if (upstreamFailure) {
        console.warn(`[OpenAI Proxy] Stream failed after messageStop, response kept: request=${requestId} model=${model.modelId} error=${describeError(upstreamFailure.error)}`);
      }
      if (!hasUsageMetadata) {
        console.warn(`[OpenAI Proxy] Stream completed with no usage metadata: request=${requestId} model=${model.modelId} stop=${stopReason ?? "none"}`);
      }
    } else {
      const events = [...received].map(([type, count]) => `${type}:${count}`).join(",") || "nothing";
      const reason = upstreamFailure ? describeError(upstreamFailure.error) : "the upstream ended the stream before messageStop";
      console.error(`[OpenAI Proxy] Stream failed: request=${requestId} model=${model.modelId} after=${elapsed()} received=${events} usage=${hasUsageMetadata ? "reported" : "none"} error=${reason}`);
    }

    // The upstream charges what it reported, so a cut-off stream is billed too.
    if (hasUsageMetadata) {
      try {
        const unbilled = unbilledRefusal({ refusal, model, hasOutput, outputTokens });
        const costBreakdown = unbilled ? NO_COST : calculateCostBreakdown({
          inputTokens,
          outputTokens,
          inputPricePerMTok: model.inputPricePerMTok,
          outputPricePerMTok: model.outputPricePerMTok,
          cacheReadTokens: cacheUsage.cacheReadTokens,
          cacheWrite5mTokens: cacheUsage.cacheWrite5mTokens,
          cacheWrite1hTokens: cacheUsage.cacheWrite1hTokens,
          cacheReadPricePerMTok: model.cacheReadPricePerMTok ?? undefined,
          cacheWrite5mPricePerMTok: model.cacheWrite5mPricePerMTok ?? undefined,
          cacheWrite1hPricePerMTok: model.cacheWrite1hPricePerMTok ?? undefined,
        });

        const settlement = await deductCredits({
          userId,
          amount: costBreakdown.total,
          type: principal.credentialType === "session" ? "chat" : "api",
          description: withNote(unbilled, `Streaming chat completion using ${model.modelId}`),
          settlementId,
          requestId,
          apiKeyId: principal.credentialType === "api_key" ? principal.credentialId : undefined,
          source: principal.credentialType === "session" ? "playground" : "api",
          modelId: model.modelId,
          inputTokens,
          outputTokens,
          cacheReadTokens: cacheUsage.cacheReadTokens,
          cacheWrite5mTokens: cacheUsage.cacheWrite5mTokens,
          cacheWrite1hTokens: cacheUsage.cacheWrite1hTokens,
          inputCost: costBreakdown.inputCost,
          outputCost: costBreakdown.outputCost,
          cacheReadCost: costBreakdown.cacheReadCost,
          cacheWrite5mCost: costBreakdown.cacheWrite5mCost,
          cacheWrite1hCost: costBreakdown.cacheWrite1hCost,
        });

        sendChunk({
          choices: [],
          usage: settledUsage(finalUsage, costBreakdown, settlement),
          ...(principal.credentialType === "session" ? { credit_usage: playgroundCreditUsage(settlement) } : {}),
        });

        // Log completion/cost for billed streams
        console.log(
          `[OpenAI Proxy] Complete: request=${requestId} model=${model.modelId} stop=${stopReason ?? (complete ? "none" : "interrupted")} input=${inputTokens} output=${outputTokens} actualCost=${costBreakdown.total.toFixed(6)} charged=${settlement.creditsCharged.toFixed(6)} balanceAfter=${settlement.balanceAfter.toFixed(6)} partial=${settlement.partiallyCharged}${client.left ? " client=left" : ""}`,
        );
      } catch (billingError) {
        console.error(
          `[OpenAI Proxy] Stream billing error: request=${requestId} model=${model.modelId}`,
          billingError instanceof Error ? { name: billingError.name, message: billingError.message } : billingError
        );
        if (principal.credentialType !== "session") {
          sendChunk({ choices: [], usage: { ...finalUsage, cost_details: { currency: "USD", status: "failed" } } });
        } else if (complete) {
          client.fail(new Error("The response completed, but playground credits could not be settled"));
        }
      }
    }

    // Stored reasoning must be findable when the client sends its next request.
    await storedReasoning;

    if (complete) {
      // Final accounting always precedes DONE; missing metadata is not a zero charge.
      if (!hasUsageMetadata) {
        sendChunk({ choices: [], usage: { ...finalUsage, cost_details: { currency: "USD", status: "unavailable" } } });
      }
      client.send(encoder.encode("data: [DONE]\n\n"));
    } else {
      // A cut-off response ends with an error event instead of DONE, so clients
      // can tell it from a complete one. OpenAI's SDKs raise it as an APIError.
      const failure: OpenAIError = { error: streamFailureError(upstreamFailure?.error) };
      client.send(encoder.encode(`data: ${JSON.stringify(failure)}\n\n`));
    }
    client.close();
  };

  trackCall(readAnswer()).catch((error) => {
    console.error(`[OpenAI Proxy] Stream failed: request=${requestId} model=${model.modelId}`, error);
    client.fail(error);
  });

  return new Response(client.body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    },
  });
}
