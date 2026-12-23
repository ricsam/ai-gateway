/**
 * The Vertex AI path of `/v1/chat/completions`: models whose provider is
 * `vertex` are sent to Vertex AI's OpenAI-compatible Chat Completions
 * endpoint. Authentication, credit admission, the output limit and image
 * downloads happen in the handler before this; here the request is built,
 * sent, billed and returned, Gemini's thought summaries are returned as
 * `reasoning_content`, its blocked answers as refusals, and its thought
 * signatures are stored and put back (see transform/vertex.ts).
 */
import { validateAliasSettings } from "../../shared/alias-options";
import { isReasoningEffort, resolveEffortLevel, resolveReasoningProfile } from "../../shared/reasoning";
import { calculateCostBreakdown, deductCredits } from "../credit-service";
import type { RoutingAlias } from "../model-routing";
import type { ProxyPrincipal } from "../proxy-auth";
import type { modelsTable } from "../schema";
import { isControllerClosedError } from "../stream-utils";
import { loadThoughtSignatures, saveThoughtSignatures } from "../thought-signature-store";
import { describeError, UPSTREAM_UNAVAILABLE_MESSAGE } from "../upstream-errors";
import {
  getVertexTarget, sendVertexChatCompletion, VertexApiError, VertexNotConfiguredError, VertexUnavailableError, vertexModelName,
} from "../vertex";
import type { ResolvedImage } from "./images";
import { errorResponse, logAbnormalStopReason, logUpstreamError, playgroundCreditUsage, STREAM_INTERRUPTED_MESSAGE, type MappedUpstreamError } from "./responses";
import { googleRefusal, refusedMessage } from "./transform/refusal";
import type { OpenAIChatCompletionRequest, OpenAIError, OpenAIUsage } from "./transform/types";
import { settledUsage } from "./transform/usage";
import { unixTimestamp } from "./transform/utils";
import {
  buildVertexRequest, finishReason, messageSignatures, responseMessage, signatureLookupKeys, sseData, StreamingChoices, StreamingSignatureCapture,
  vertexUsage, type BilledUsage, type VertexUsage,
} from "./transform/vertex";

type Model = typeof modelsTable.$inferSelect;
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export interface VertexChatParams {
  body: OpenAIChatCompletionRequest;
  model: Model;
  alias?: RoutingAlias;
  principal: ProxyPrincipal;
  requestId: string;
  /** The gateway's own ID of the call, to settle it under. */
  settlementId: string;
  remoteImages?: Map<string, ResolvedImage>;
  signal: AbortSignal;
}

class VertexRequestError extends Error {
  constructor(message: string, readonly code: string, readonly param: string) { super(message); }
}

/**
 * The thinking level to send: a pinned alias's effort, or the request's (or
 * the model's default) when the model has reasoning controls enabled. Gemini
 * always thinks, so `none` sends no level and leaves the model's default, as
 * for Claude models that cannot turn thinking off.
 */
export function thinkingLevel(body: OpenAIChatCompletionRequest, model: Model, alias?: RoutingAlias): string | undefined {
  const profile = resolveReasoningProfile(model.modelId, model.reasoningMode);
  const pinned = alias && alias.reasoningSource !== "client" ? alias : undefined;
  if (pinned) {
    const invalid = validateAliasSettings(model, pinned);
    if (invalid) throw new VertexRequestError(invalid, "invalid_alias_configuration", "model");
    return pinned.thinking && pinned.effort ? resolveEffortLevel(pinned.effort, profile.efforts) : undefined;
  }
  const requested = body.reasoning_effort ?? (isReasoningEffort(model.defaultReasoningEffort) ? model.defaultReasoningEffort : undefined);
  if (!model.thinking || !requested || requested === "none") return undefined;
  return resolveEffortLevel(requested, profile.efforts);
}

/**
 * Whether to ask for thought summaries: for Gemini models with reasoning
 * enabled, at every effort, since Gemini thinks at its default level too.
 */
export function includesThoughts(model: Model): boolean {
  return model.thinking && resolveReasoningProfile(model.modelId, model.reasoningMode).style === "gemini";
}

/** The OpenAI error for a failed Vertex call; Vertex's own messages are kept, addresses are not. */
export function mapVertexError(error: unknown): MappedUpstreamError {
  if (error instanceof VertexNotConfiguredError) {
    return { status: 503, type: "server_error", code: "provider_not_configured", message: "Google Vertex AI is not configured", kind: "provider" };
  }
  if (error instanceof VertexUnavailableError) {
    return { status: 503, type: "server_error", code: "service_unavailable", message: UPSTREAM_UNAVAILABLE_MESSAGE, kind: "unavailable" };
  }
  if (error instanceof VertexApiError) {
    const { status, message } = error;
    if (status === 502 || status === 503 || status === 504) return { status: 503, type: "server_error", code: "service_unavailable", message: UPSTREAM_UNAVAILABLE_MESSAGE, kind: "unavailable" };
    if (status === 401 || status === 403) return { status: 403, type: "permission_error", code: "access_denied", message, kind: "provider" };
    if (status === 404) return { status: 404, type: "not_found_error", code: "model_not_found", message, kind: "provider" };
    if (status === 429) return { status: 429, type: "rate_limit_error", code: "rate_limit_exceeded", message, kind: "provider" };
    if (status === 408) return { status: 408, type: "timeout_error", code: "timeout", message, kind: "provider" };
    if (status >= 500) return { status: 500, type: "server_error", code: "internal_error", message, kind: "provider" };
    return { status: 400, type: "invalid_request_error", code: "invalid_request", message, kind: "provider" };
  }
  return { status: 500, type: "server_error", code: "internal_error", message: "Internal server error", kind: "unexpected" };
}

async function storeSignatures(principal: ProxyPrincipal, model: Model, signatures: Map<string, string>, requestId: string): Promise<void> {
  if (signatures.size === 0) return;
  try {
    await saveThoughtSignatures({ userId: principal.userId, modelId: model.modelId }, signatures);
  } catch (error) {
    console.error(`[OpenAI Proxy] Storing thought signatures failed: request=${requestId} model=${model.modelId}`, error instanceof Error ? error.message : error);
  }
}

/** Bill a response's usage and return the usage the client gets with its cost. Throws when settlement fails. */
async function settle(params: Pick<VertexChatParams, "principal" | "model" | "requestId" | "settlementId"> & { billed: BilledUsage; usage: OpenAIUsage; streaming: boolean }) {
  const { principal, model, requestId, settlementId, billed } = params;
  const costs = calculateCostBreakdown({
    inputTokens: billed.inputTokens,
    outputTokens: billed.outputTokens,
    cacheReadTokens: billed.cacheReadTokens,
    inputPricePerMTok: model.inputPricePerMTok,
    outputPricePerMTok: model.outputPricePerMTok,
    cacheReadPricePerMTok: model.cacheReadPricePerMTok ?? undefined,
  });
  const settlement = await deductCredits({
    userId: principal.userId,
    amount: costs.total,
    type: principal.credentialType === "session" ? "chat" : "api",
    description: `${params.streaming ? "Streaming chat completion" : "Chat completion"} using ${model.modelId}`,
    settlementId,
    requestId,
    apiKeyId: principal.credentialType === "api_key" ? principal.credentialId : undefined,
    source: principal.credentialType === "session" ? "playground" : "api",
    modelId: model.modelId,
    inputTokens: billed.inputTokens,
    outputTokens: billed.outputTokens,
    cacheReadTokens: billed.cacheReadTokens,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    inputCost: costs.inputCost,
    outputCost: costs.outputCost,
    cacheReadCost: costs.cacheReadCost,
    cacheWrite5mCost: 0,
    cacheWrite1hCost: 0,
  });
  console.log(
    `[OpenAI Proxy] Complete: request=${requestId} model=${model.modelId} provider=vertex input=${billed.inputTokens} cacheRead=${billed.cacheReadTokens} output=${billed.outputTokens} actualCost=${costs.total.toFixed(6)} charged=${settlement.creditsCharged.toFixed(6)} balanceAfter=${settlement.balanceAfter.toFixed(6)} partial=${settlement.partiallyCharged}`,
  );
  return { usage: settledUsage(params.usage, costs, settlement), settlement };
}

/** Handle a chat completion for a Vertex AI model. */
export async function handleVertexChatCompletion(params: VertexChatParams): Promise<Response> {
  const { body, model, principal, requestId, signal } = params;
  const streaming = body.stream === true;
  let effort: string | undefined;
  try {
    effort = thinkingLevel(body, model, params.alias);
  } catch (error) {
    if (error instanceof VertexRequestError) return errorResponse(error.message, "invalid_request_error", 400, error.code, error.param);
    throw error;
  }

  // A missing signature only degrades the answer, so a failed lookup does not fail the request.
  let signatures = new Map<string, string>();
  try {
    signatures = await loadThoughtSignatures({ userId: principal.userId, modelId: model.modelId }, signatureLookupKeys(body.messages));
  } catch (error) {
    console.error(`[OpenAI Proxy] Loading thought signatures failed: request=${requestId} model=${model.modelId}`, error instanceof Error ? error.message : error);
  }
  const { request, restored, placeholders } = buildVertexRequest(body, {
    model: vertexModelName(model.modelId),
    maxTokens: body.max_tokens ?? model.maxOutputTokens,
    effort,
    includeThoughts: includesThoughts(model),
    stream: streaming,
    remoteImages: params.remoteImages,
    signatures,
  });
  if (restored || placeholders) {
    console.log(`[OpenAI Proxy] Thought signatures: request=${requestId} model=${model.modelId} restored=${restored} placeholders=${placeholders}`);
  }

  const upstreamAbort = new AbortController();
  const onAbort = () => upstreamAbort.abort(new Error("Client request aborted"));
  if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort);
  try {
    const target = await getVertexTarget(model.region);
    const response = await sendVertexChatCompletion(target, request, upstreamAbort.signal);
    if (streaming) return streamResponse(params, response, upstreamAbort, onAbort);
    signal.removeEventListener("abort", onAbort);
    return await completeResponse(params, await response.json());
  } catch (error) {
    signal.removeEventListener("abort", onAbort);
    if (signal.aborted) {
      console.info(`[OpenAI Proxy] Request canceled: request=${requestId} model=${model.modelId} stream=${streaming} before the upstream answered`);
      return errorResponse("Client request aborted", "invalid_request_error", 400, "request_aborted");
    }
    const mapped = mapVertexError(error);
    logUpstreamError(mapped, error, requestId, model.modelId, streaming);
    return errorResponse(mapped.message, mapped.type, mapped.status, mapped.code);
  }
}

async function completeResponse(params: VertexChatParams, raw: unknown): Promise<Response> {
  const { body, model, principal, requestId } = params;
  const value = isObject(raw) ? raw : {};
  const choices = Array.isArray(value.choices) ? value.choices.filter(isObject) : [];
  const { usage, billed } = vertexUsage(value.usage as VertexUsage | undefined, model.cacheReadPricePerMTok !== null);
  const converted = choices.map((choice, index) => {
    const message = responseMessage(choice.message);
    const refusal = googleRefusal(choice.finish_reason, message.refusal);
    return {
      index: typeof choice.index === "number" ? choice.index : index,
      message: refusal ? refusedMessage(message.content, refusal) : message,
      finish_reason: finishReason(choice.finish_reason) ?? "stop",
      logprobs: null,
      ...(refusal && { stop_details: refusal.details }),
    };
  });
  const refusal = googleRefusal(choices[0]?.finish_reason);
  if (refusal) logAbnormalStopReason("content_filter", model, requestId, false, refusal);
  const result: Json = {
    id: requestId,
    object: "chat.completion",
    created: typeof value.created === "number" ? value.created : unixTimestamp(),
    model: body.model,
    choices: converted,
    usage,
  };
  // Keyed by the answer as the client sends it back: without the thought summaries. A refusal has none.
  const stored = storeSignatures(principal, model, messageSignatures(converted[0]?.message), requestId);
  if (!isObject(value.usage)) {
    result.usage = { ...usage, cost_details: { currency: "USD", status: "unavailable" } };
  } else {
    try {
      const settled = await settle({ ...params, billed, usage, streaming: false });
      result.usage = settled.usage;
      if (principal.credentialType === "session") result.credit_usage = playgroundCreditUsage(settled.settlement);
    } catch (error) {
      if (principal.credentialType === "session") throw error;
      console.error("[OpenAI Proxy] Billing settlement failed", error instanceof Error ? error.message : "unknown error");
      result.usage = { ...usage, cost_details: { currency: "USD", status: "failed" } };
    }
  }
  await stored;
  return Response.json(result);
}

/** The error a stream event carries: `{ error }` or an array of them. */
function streamEventError(event: unknown): { message: string } | undefined {
  const first = Array.isArray(event) ? event[0] : event;
  if (!isObject(first) || !first.error) return undefined;
  const message = isObject(first.error) && typeof first.error.message === "string" ? first.error.message : "The upstream model provider reported an error";
  return { message };
}

function streamResponse(params: VertexChatParams, response: Response, upstreamAbort: AbortController, onAbort: () => void): Response {
  const { body, model, principal, requestId, signal } = params;
  const startedAt = performance.now();
  const created = unixTimestamp();
  const encoder = new TextEncoder();
  const capture = new StreamingSignatureCapture();
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const canceled = () => closed || signal.aborted || upstreamAbort.signal.aborted;
      const enqueue = (text: string): boolean => {
        if (canceled()) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch (error) {
          if (!isControllerClosedError(error)) throw error;
          closed = true;
          upstreamAbort.abort(error);
          return false;
        }
      };
      const send = (chunk: Json) => enqueue(`data: ${JSON.stringify(chunk)}\n\n`);
      // Flush a first byte and keep the connection alive while Gemini thinks.
      enqueue(": heartbeat\n\n");
      const heartbeat = setInterval(() => { if (canceled()) clearInterval(heartbeat); else enqueue(": heartbeat\n\n"); }, 5_000);

      const converter = new StreamingChoices();
      let rawUsage: VertexUsage | undefined;
      let done = false;
      let failure: { message: string; code: string } | undefined;
      let chunks = 0;
      try {
        for await (const data of sseData(response.body!)) {
          if (canceled()) break;
          if (data.trim() === "[DONE]") { done = true; break; }
          let event: unknown;
          try { event = JSON.parse(data); } catch {
            console.warn(`[OpenAI Proxy] Unparsable Vertex stream event: request=${requestId} model=${model.modelId}`);
            continue;
          }
          const eventError = streamEventError(event);
          if (eventError) { failure = { message: eventError.message, code: "upstream_error" }; break; }
          if (!isObject(event)) continue;
          if (isObject(event.usage)) rawUsage = event.usage as VertexUsage;
          const choice = Array.isArray(event.choices) ? event.choices.find(isObject) : undefined;
          if (!choice) continue;
          capture.delta(choice.delta);
          chunks++;
          if (!converter.convert(choice).every((converted) => send({
            id: requestId, object: "chat.completion.chunk", created, model: body.model, choices: [converted],
          }))) break;
        }
      } catch (error) {
        if (!canceled()) {
          failure = { message: STREAM_INTERRUPTED_MESSAGE, code: "stream_interrupted" };
          console.error(`[OpenAI Proxy] Vertex stream read failed: request=${requestId} model=${model.modelId} error=${describeError(error)}`);
        }
      } finally {
        clearInterval(heartbeat);
        signal.removeEventListener("abort", onAbort);
      }

      const { refusal } = converter;
      if (refusal) logAbnormalStopReason("content_filter", model, requestId, true, refusal);
      const outcome = done ? "complete" : canceled() ? "canceled" : "failed";
      if (outcome === "failed") {
        failure ??= { message: STREAM_INTERRUPTED_MESSAGE, code: "stream_interrupted" };
        console.error(`[OpenAI Proxy] Stream failed: request=${requestId} model=${model.modelId} provider=vertex after=${Math.round(performance.now() - startedAt)}ms chunks=${chunks} usage=${rawUsage ? "reported" : "none"} error=${failure.message}`);
      } else if (outcome === "canceled") {
        console.info(`[OpenAI Proxy] Stream canceled: request=${requestId} model=${model.modelId} ${rawUsage ? "billed using reported usage" : "no usage reported, not billed"}`);
      }

      // What the upstream reported is charged, also for a cut-off or canceled stream.
      const { usage, billed } = vertexUsage(rawUsage, model.cacheReadPricePerMTok !== null);
      let settledOk = true;
      if (rawUsage) {
        try {
          const settled = await settle({ ...params, billed, usage, streaming: true });
          send({ id: requestId, object: "chat.completion.chunk", created, model: body.model, choices: [], usage: settled.usage,
            ...(principal.credentialType === "session" && { credit_usage: playgroundCreditUsage(settled.settlement) }) });
        } catch (error) {
          console.error(`[OpenAI Proxy] Stream billing error: request=${requestId} model=${model.modelId}`, error instanceof Error ? error.message : error);
          if (principal.credentialType === "session") settledOk = false;
          else send({ id: requestId, object: "chat.completion.chunk", created, model: body.model, choices: [], usage: { ...usage, cost_details: { currency: "USD", status: "failed" } } });
        }
      } else if (outcome === "complete") {
        console.warn(`[OpenAI Proxy] Stream completed with no usage: request=${requestId} model=${model.modelId}`);
        send({ id: requestId, object: "chat.completion.chunk", created, model: body.model, choices: [], usage: { ...usage, cost_details: { currency: "USD", status: "unavailable" } } });
      }

      // Signatures must be findable when the client sends its next request. A refused turn must not be sent back.
      if (outcome === "complete" && !refusal) await storeSignatures(principal, model, capture.finish(), requestId);

      if (canceled()) return;
      try {
        if (!settledOk && outcome === "complete") {
          controller.error(new Error("The response completed, but playground credits could not be settled"));
          return;
        }
        if (outcome === "complete") enqueue("data: [DONE]\n\n");
        else if (failure) enqueue(`data: ${JSON.stringify({ error: { message: failure.message, type: "server_error", code: failure.code, param: null } } satisfies OpenAIError)}\n\n`);
        controller.close();
      } catch (error) {
        if (!isControllerClosedError(error)) throw error;
      }
    },
    cancel(reason) {
      closed = true;
      console.info(`[OpenAI Proxy] Stream canceled: request=${requestId} model=${model.modelId} ${typeof reason === "string" ? reason : "consumer canceled stream"}`);
      upstreamAbort.abort(reason);
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" },
  });
}
