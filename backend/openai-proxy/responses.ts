/**
 * Responses and logging shared by the Bedrock and Vertex AI paths of the
 * OpenAI-compatible endpoint.
 */
import type { ModelIdentity } from "@/shared/reasoning";
import { describeError } from "../upstream-errors";
import { loggedCategory, type Refusal } from "./transform/refusal";
import type { OpenAICreditUsage, OpenAIError, OpenAIErrorType } from "./transform/types";

/**
 * Create an OpenAI-style error response
 */
export function errorResponse(
  message: string,
  type: OpenAIErrorType,
  status: number,
  code?: string,
  param?: string | null,
): Response {
  const error: OpenAIError = {
    error: {
      message,
      type,
      code: code ?? null,
      ...(param !== undefined && { param }),
    },
  };
  return Response.json(error, { status });
}

/** The response to a request whose client has left without an answer. */
export function clientAbortedResponse(): Response {
  return errorResponse("Client request aborted", "invalid_request_error", 400, "request_aborted");
}

/** For a client that left before its request was sent to the provider: it costs nothing. */
export function clientLeftResponse(requestId: string, modelId: string): Response {
  console.info(`[OpenAI Proxy] Client left before the request was sent: request=${requestId} model=${modelId}`);
  return clientAbortedResponse();
}

export interface MappedUpstreamError {
  status: number;
  type: OpenAIErrorType;
  code: string;
  message: string;
  /** provider: an answer from the provider; unavailable: it could not be reached; unexpected: the gateway's own failure. */
  kind: "provider" | "unavailable" | "unexpected";
}

/** Log a failed upstream call with the request it belongs to; upstream addresses stay here. */
export function logUpstreamError(mapped: MappedUpstreamError, error: unknown, requestId: string, modelId: string, streaming: boolean): void {
  const context = `request=${requestId} model=${modelId} stream=${streaming} status=${mapped.status} code=${mapped.code}`;
  if (mapped.kind === "unexpected") {
    console.error(`[OpenAI Proxy] Request failed: ${context}`, error);
  } else if (mapped.kind === "unavailable") {
    console.error(`[OpenAI Proxy] Upstream unavailable: ${context} error=${describeError(error)}`);
  } else {
    (mapped.status >= 500 ? console.error : console.warn)(`[OpenAI Proxy] Upstream error: ${context} error=${describeError(error)}`);
  }
}

/**
 * Warn when a response ended for a reason other than finishing its turn or
 * calling a tool, such as a content filter, guardrail or output limit. For a
 * refusal, the line names the category; the provider's explanation stays out of
 * the log, like the conversation itself.
 */
export function logAbnormalStopReason(reason: string | undefined, model: ModelIdentity, requestId: string, streaming: boolean, refusal: Refusal | null): void {
  if (!reason || reason === "end_turn" || reason === "tool_use" || reason === "stop_sequence") return;
  const category = refusal ? ` category=${loggedCategory(refusal, model)}` : "";
  console.warn(`[OpenAI Proxy] Stop reason: request=${requestId} model=${model.modelId} stream=${streaming} stop=${reason}${category}`);
}

export function playgroundCreditUsage(settlement: {
  actualCost: number;
  creditsCharged: number;
  balanceAfter: number;
  partiallyCharged: boolean;
}): OpenAICreditUsage {
  return {
    actual_cost: settlement.actualCost,
    credits_charged: settlement.creditsCharged,
    balance_after: settlement.balanceAfter,
    partially_charged: settlement.partiallyCharged,
  };
}

export const STREAM_INTERRUPTED_MESSAGE = "The upstream model provider's stream ended before the response was complete";
