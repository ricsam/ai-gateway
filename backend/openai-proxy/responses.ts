/**
 * Responses and logging shared by the Bedrock and Vertex AI paths of the
 * OpenAI-compatible endpoint.
 */
import { describeError } from "../upstream-errors";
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
