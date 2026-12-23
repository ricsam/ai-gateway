/**
 * The Vertex AI path of `/v1/chat/completions`: models whose provider is
 * `vertex` are sent to Vertex AI's OpenAI-compatible Chat Completions
 * endpoint. Authentication, credit admission, the output limit and image
 * downloads happen in the handler before this; here the request is built,
 * sent, billed and returned, Gemini's thought summaries are returned as
 * `reasoning_content`, its blocked answers as refusals, and its thought
 * signatures are stored and put back (see transform/vertex.ts). An answer that
 * its client doesn't wait for is canceled and costs nothing (see VertexCall).
 */
import { validateAliasSettings } from "../../shared/alias-options";
import { isReasoningEffort, resolveEffortLevel, resolveReasoningProfile } from "../../shared/reasoning";
import { calculateCostBreakdown, deductCredits } from "../credit-service";
import type { RoutingAlias } from "../model-routing";
import type { ProxyPrincipal } from "../proxy-auth";
import type { modelsTable } from "../schema";
import { callLimit, trackCall } from "../provider-calls";
import { clientStream } from "../stream-utils";
import { loadThoughtSignatures, saveThoughtSignatures } from "../thought-signature-store";
import { describeError, UPSTREAM_UNAVAILABLE_MESSAGE } from "../upstream-errors";
import {
  getVertexTarget, sendVertexChatCompletion, VertexApiError, VertexNotConfiguredError, VertexUnavailableError, vertexModelName,
} from "../vertex";
import type { ResolvedImage } from "./images";
import { clientAbortedResponse, clientLeftResponse, errorResponse, logAbnormalStopReason, logUpstreamError, playgroundCreditUsage, STREAM_INTERRUPTED_MESSAGE, type MappedUpstreamError } from "./responses";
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
 * A request to Vertex AI. It ends with its client: when the client leaves before the answer is complete, the request
 * is canceled and costs nothing. A complete answer is charged, with or without its client.
 */
class VertexCall {
  private readonly startedAt = performance.now();
  private readonly cancellation = new AbortController();
  private complete = false;
  /** Ends the request when it is canceled, or when it runs for too long. */
  readonly signal = AbortSignal.any([this.cancellation.signal, callLimit()]);

  constructor(private readonly description: string) {}

  get canceled(): boolean { return this.cancellation.signal.aborted; }
  get elapsed(): string { return `${Math.round(performance.now() - this.startedAt)}ms`; }

  /** Nothing is canceled any more: the answer is complete, or it ended without being so. */
  close(): void { this.complete = true; }

  clientLeft(): void {
    if (this.canceled) return;
    const outcome = this.complete ? "reading the answer to its end" : "answer canceled and not charged";
    console.info(`[OpenAI Proxy] Client left, ${outcome}: ${this.description} after=${this.elapsed}`);
    if (!this.complete) this.cancellation.abort();
  }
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
async function settle(params: Pick<VertexChatParams, "principal" | "model" | "requestId" | "settlementId"> & { billed: BilledUsage; usage: OpenAIUsage; streaming: boolean; clientLeft: () => boolean }) {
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
    `[OpenAI Proxy] Complete: request=${requestId} model=${model.modelId} provider=vertex input=${billed.inputTokens} cacheRead=${billed.cacheReadTokens} output=${billed.outputTokens} actualCost=${costs.total.toFixed(6)} charged=${settlement.creditsCharged.toFixed(6)} balanceAfter=${settlement.balanceAfter.toFixed(6)} partial=${settlement.partiallyCharged}${params.clientLeft() ? " client=left" : ""}`,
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

  const call = new VertexCall(`request=${requestId} model=${model.modelId} stream=${streaming}`);
  const onLeave = () => call.clientLeft();
  try {
    const target = await getVertexTarget(model.region);
    if (signal.aborted) return clientLeftResponse(requestId, model.modelId);
    signal.addEventListener("abort", onLeave);
    const response = await sendVertexChatCompletion(target, request, call.signal);
    if (streaming) return streamResponse(params, call, response);
    const answer = await response.json();
    call.close();
    return await completeResponse(params, answer);
  } catch (error) {
    if (call.canceled) return clientAbortedResponse();
    const mapped = mapVertexError(error);
    logUpstreamError(mapped, error, requestId, model.modelId, streaming);
    return errorResponse(mapped.message, mapped.type, mapped.status, mapped.code);
  } finally {
    signal.removeEventListener("abort", onLeave);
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
      const settled = await settle({ ...params, billed, usage, streaming: false, clientLeft: () => params.signal.aborted });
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

function streamResponse(params: VertexChatParams, call: VertexCall, response: Response): Response {
  const { body, model, principal, requestId, signal } = params;
  const client = clientStream(signal, () => call.clientLeft());
  const encoder = new TextEncoder();
  const chunkHead = { id: requestId, object: "chat.completion.chunk", created: unixTimestamp(), model: body.model };
  const send = (data: Json) => { if (!client.left) client.send(encoder.encode(`data: ${JSON.stringify(data)}\n\n`)); };

  /** Pass Vertex AI's events on until the answer ends or is canceled, then settle the call. */
  const readAnswer = async (): Promise<void> => {
    // Flush a first byte and keep the connection alive while Gemini thinks.
    const heartbeatBytes = encoder.encode(": heartbeat\n\n");
    client.send(heartbeatBytes);
    const heartbeat = setInterval(() => { if (!client.send(heartbeatBytes)) clearInterval(heartbeat); }, 5_000);

    const converter = new StreamingChoices();
    const capture = new StreamingSignatureCapture();
    let rawUsage: VertexUsage | undefined;
    let done = false;
    let failure: { message: string; code: string } | undefined;
    let chunks = 0;
    try {
      for await (const data of sseData(response.body!)) {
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
        // Only usage follows the finish reason: the answer is complete.
        if (finishReason(choice.finish_reason)) call.close();
        capture.delta(choice.delta);
        chunks++;
        for (const converted of converter.convert(choice)) send({ ...chunkHead, choices: [converted] });
      }
    } catch (error) {
      if (!call.canceled) {
        failure = { message: STREAM_INTERRUPTED_MESSAGE, code: "stream_interrupted" };
        console.error(`[OpenAI Proxy] Vertex stream read failed: request=${requestId} model=${model.modelId} error=${describeError(error)}`);
      }
    } finally {
      clearInterval(heartbeat);
    }
    if (call.canceled) return;
    call.close();

    const { refusal } = converter;
    if (refusal) logAbnormalStopReason("content_filter", model, requestId, true, refusal);
    if (!done) {
      failure ??= { message: STREAM_INTERRUPTED_MESSAGE, code: "stream_interrupted" };
      console.error(`[OpenAI Proxy] Stream failed: request=${requestId} model=${model.modelId} provider=vertex after=${call.elapsed} chunks=${chunks} usage=${rawUsage ? "reported" : "none"} error=${failure.message}`);
    }

    // What the upstream reported is charged, also for a cut-off stream.
    const { usage, billed } = vertexUsage(rawUsage, model.cacheReadPricePerMTok !== null);
    if (rawUsage) {
      try {
        const settled = await settle({ ...params, billed, usage, streaming: true, clientLeft: () => client.left });
        send({ ...chunkHead, choices: [], usage: settled.usage, ...(principal.credentialType === "session" && { credit_usage: playgroundCreditUsage(settled.settlement) }) });
      } catch (error) {
        console.error(`[OpenAI Proxy] Stream billing error: request=${requestId} model=${model.modelId}`, error instanceof Error ? error.message : error);
        if (principal.credentialType !== "session") send({ ...chunkHead, choices: [], usage: { ...usage, cost_details: { currency: "USD", status: "failed" } } });
        else if (done) client.fail(new Error("The response completed, but playground credits could not be settled"));
      }
    } else if (done) {
      console.warn(`[OpenAI Proxy] Stream completed with no usage: request=${requestId} model=${model.modelId}`);
      send({ ...chunkHead, choices: [], usage: { ...usage, cost_details: { currency: "USD", status: "unavailable" } } });
    }

    // Signatures must be findable when the client sends its next request. A refused turn must not be sent back.
    if (done && !refusal) await storeSignatures(principal, model, capture.finish(), requestId);

    if (done) client.send(encoder.encode("data: [DONE]\n\n"));
    else if (failure) send({ error: { message: failure.message, type: "server_error", code: failure.code, param: null } } satisfies OpenAIError);
    client.close();
  };

  trackCall(readAnswer()).catch((error) => {
    console.error(`[OpenAI Proxy] Stream failed: request=${requestId} model=${model.modelId} provider=vertex`, error);
    client.fail(error);
  });

  return new Response(client.body, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" },
  });
}
