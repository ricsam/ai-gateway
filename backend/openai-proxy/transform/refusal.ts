/**
 * Safety refusals in OpenAI's format.
 *
 * A provider's safety check can stop a response before any output, after part
 * of the text, or after a complete tool call. What came before it is no answer,
 * and its tool calls must not run. The client gets finish reason
 * `content_filter`, a `refusal` text to show, and `stop_details` with what the
 * provider said (a gateway extension, see OpenAIStopDetails).
 *
 * Only the stop reason tells a refusal: the category and the explanation can
 * both be missing.
 */
import type { ConverseCommandInput } from "@aws-sdk/client-bedrock-runtime";
import { detectReasoningProfile, parseClaudeModel } from "@/shared/reasoning";
import type { OpenAIChunkChoice, OpenAIResponseMessage, OpenAIStopDetails } from "./types";
import { mapStopReason, type FinishReason } from "./utils";

export interface Refusal {
  /** What to show the user: the provider's explanation, or the gateway's own sentence. Never empty. */
  text: string;
  details: OpenAIStopDetails;
}

const PROVIDER_REFUSAL = "The model provider's safety check stopped this response.";
const GUARDRAIL_REFUSAL = "An Amazon Bedrock guardrail stopped this response.";

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown): string | null => typeof value === "string" && value.trim() ? value : null;

function refused(category: unknown, explanation: unknown, unexplained = PROVIDER_REFUSAL): Refusal {
  const details: OpenAIStopDetails = { type: "refusal", category: nonEmpty(category), explanation: nonEmpty(explanation) };
  return { text: details.explanation ?? unexplained, details };
}

/**
 * Where a Bedrock response holds Claude's `stop_details`. Converse has them at
 * the top. ConverseStream reads paths from Claude's own last event, which has
 * them in its `delta`. Bedrock ignores a path that a response doesn't have.
 */
const STOP_DETAILS_PATHS = ["/stop_details", "/delta/stop_details"];

/**
 * Whether the model can refuse and say why: Claude 4 and later. An ID that
 * hides the model, such as an application inference profile's ARN, counts when
 * the model is configured with one of Claude's reasoning controls.
 */
function explainsRefusals(model: { modelId: string; reasoningMode: string | null }): boolean {
  const claude = parseClaudeModel(model.modelId);
  if (claude) return claude.major === null || claude.major >= 4;
  return detectReasoningProfile(model.modelId) === null && (model.reasoningMode?.startsWith("anthropic_") ?? false);
}

/** Ask Bedrock to return the category and explanation of a refusal, which it otherwise leaves out. */
export function withStopDetails(request: ConverseCommandInput, model: { modelId: string; reasoningMode: string | null }): ConverseCommandInput {
  if (!explainsRefusals(model)) return request;
  return { ...request, additionalModelResponseFieldPaths: [...request.additionalModelResponseFieldPaths ?? [], ...STOP_DETAILS_PATHS] };
}

/**
 * The refusal a Bedrock response ended with, or null. `additionalFields` are
 * its additional model response fields. A guardrail that only masks values ends
 * its answer with the same stop reason as one that blocks it. Only a trace,
 * which holds the unmasked values, tells the two apart, so both are refusals.
 */
export function bedrockRefusal(stopReason: string | undefined, additionalFields: unknown): Refusal | null {
  if (mapStopReason(stopReason) !== "content_filter") return null;
  if (stopReason === "guardrail_intervened") return refused("guardrail", null, GUARDRAIL_REFUSAL);
  const fields = isObject(additionalFields) ? additionalFields : {};
  const details = [fields, fields.delta].map((holder) => isObject(holder) ? holder.stop_details : undefined).find(isObject);
  return refused(details?.category, details?.explanation);
}

/** Google's finish reason for a blocked answer, which can end in Gemini's own reason: `content_filter: PROHIBITED_CONTENT`. */
const GOOGLE_CONTENT_FILTER = /^\s*content_filter\s*(?::(.*))?$/is;

/** The refusal a finish reason of Google's OpenAI-compatible endpoint stands for, or null. `text` is a refusal text it sent itself. */
export function googleRefusal(finishReason: unknown, text?: unknown): Refusal | null {
  const match = typeof finishReason === "string" ? GOOGLE_CONTENT_FILTER.exec(finishReason) : null;
  return match && refused(match[1]?.trim().toLowerCase(), text);
}

/** The message of a refused response that was not streamed: the text before the refusal, without tool calls. */
export function refusedMessage(content: string | null, refusal: Refusal): OpenAIResponseMessage {
  return { role: "assistant", content, refusal: refusal.text };
}

/** The choices that finish a stream, each for a chunk of its own: a refusal's text comes before the finish reason. */
export function finishChoices(finishReason: FinishReason, refusal: Refusal | null): OpenAIChunkChoice[] {
  const finish: OpenAIChunkChoice = { index: 0, delta: {}, finish_reason: finishReason, logprobs: null };
  if (!refusal) return [finish];
  return [
    { index: 0, delta: { refusal: refusal.text }, finish_reason: null, logprobs: null },
    { ...finish, stop_details: refusal.details },
  ];
}
