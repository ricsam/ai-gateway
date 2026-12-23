/**
 * OpenAI Chat Completions requests and responses for Vertex AI's
 * OpenAI-compatible endpoint.
 *
 * Vertex takes OpenAI's format, so requests mostly pass through. The gateway
 * still owns what it owns for Bedrock: the model name, the output limit,
 * reasoning effort, image downloads, and usage reporting and billing. Gemini
 * adds thought signatures (`extra_content.google.thought_signature`) on the
 * first tool call of a turn and on answers. Vertex rejects a tool call sent
 * back without its signature, and OpenAI-format clients drop them, so the
 * gateway stores them by tool call ID or answer text and puts them back.
 *
 * Gemini returns summaries of its thinking only when Gemini's own
 * `thinking_config` asks for them, which Vertex refuses next to
 * `reasoning_effort`. Vertex puts them in `content`: streamed as deltas marked
 * `extra_content.google.thought`, otherwise in `<think>` tags before the
 * answer. The gateway returns them as `reasoning_content`, like Claude's
 * reasoning on Bedrock, and keeps them out of the answer and its signature.
 *
 * A blocked answer finishes with `content_filter`, often with Gemini's reason
 * after it (`content_filter: PROHIBITED_CONTENT`) and without a message or
 * delta. It becomes a refusal, as for Claude (see refusal.ts).
 */
import { createHash } from "node:crypto";
import { decodeImageDataUrl, imageUrlKind, ImageInputError, type ResolvedImage } from "../images";
import { finishChoices, googleRefusal, type Refusal } from "./refusal";
import type { OpenAIContentPart, OpenAIExtraContent, OpenAIMessage, OpenAIUsage, OpenAIChatCompletionRequest } from "./types";
import type { FinishReason } from "./utils";

/** What Gemini accepts in place of a signature it requires but the gateway no longer has (see buildVertexRequest). */
export const SKIP_SIGNATURE = "skip_thought_signature_validator";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** The lookup key of a tool call's signature. */
export function toolSignatureKey(toolCallId: string): string {
  return `tool:${toolCallId}`;
}

/** The lookup key of an answer's signature: the SHA-256 of its text. */
export function textSignatureKey(text: string): string {
  return `text:${createHash("sha256").update(text).digest("hex")}`;
}

export function signatureOf(extra: unknown): string | undefined {
  if (!isObject(extra) || !isObject(extra.google)) return undefined;
  const signature = extra.google.thought_signature;
  return typeof signature === "string" && signature ? signature : undefined;
}

function withSignature(signature: string): OpenAIExtraContent {
  return { google: { thought_signature: signature } };
}

/** The text of an assistant message as it is sent to Vertex (and as its signature is keyed). */
function assistantText(content: Extract<OpenAIMessage, { role: "assistant" }>["content"]): string | null {
  if (content === undefined || content === null) return null;
  if (typeof content === "string") return content;
  return content.map((part) => part.type === "text" ? part.text : part.refusal).join("");
}

/** Lookup keys of the signatures a request's assistant turns may need, except those the client sent itself. */
export function signatureLookupKeys(messages: readonly OpenAIMessage[]): string[] {
  const keys: string[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      if (!signatureOf(call.extra_content)) keys.push(toolSignatureKey(call.id));
    }
    const text = assistantText(message.content);
    if (text && !signatureOf(message.extra_content)) keys.push(textSignatureKey(text));
  }
  return keys;
}

function imageDataUrl(image: ResolvedImage): string {
  return `data:image/${image.format};base64,${Buffer.from(image.bytes).toString("base64")}`;
}

/**
 * Content parts with images as data URLs. The gateway downloads http(s) images
 * itself, under its own SSRF policy and switch, as it does for Bedrock, and
 * sends Vertex the bytes with the type their content shows.
 */
function contentParts(parts: OpenAIContentPart[], remoteImages: ReadonlyMap<string, ResolvedImage> | undefined): Json[] {
  return parts.map((part) => {
    if (part.type !== "image_url") return { ...part };
    const url = part.image_url.url;
    const image = imageUrlKind(url) === "remote" ? remoteImages?.get(url) : decodeImageDataUrl(url);
    if (!image) throw new ImageInputError("Image URL was not downloaded", "invalid_image_url");
    return { type: "image_url", image_url: { url: imageDataUrl(image), ...(part.image_url.detail && { detail: part.image_url.detail }) } };
  });
}

/** Request options forwarded to Vertex as the client sent them. Others (extra_body, web_search_options, …) are not. */
const FORWARDED_OPTIONS = [
  "temperature", "top_p", "stop", "seed", "frequency_penalty", "presence_penalty", "response_format", "tools", "tool_choice",
] as const;

export interface VertexRequestOptions {
  /** Vertex's model name, such as google/gemini-4-neon. */
  model: string;
  maxTokens: number;
  /** Thinking level to send; undefined leaves the model default. */
  effort?: string;
  /**
   * Gemini: ask for thought summaries. The level then goes in Gemini's
   * `thinking_config` instead of `reasoning_effort`, which Vertex refuses next to it.
   */
  includeThoughts?: boolean;
  stream: boolean;
  remoteImages?: ReadonlyMap<string, ResolvedImage>;
  /** Stored signatures by lookup key. */
  signatures: ReadonlyMap<string, string>;
}

/**
 * The Vertex request for a validated OpenAI request. Assistant turns get their
 * stored signatures back unless the client sent them. The first tool call of
 * an assistant turn after the last user message must carry one: when the
 * gateway has none (it expired, or another model produced the turn), it sends
 * Gemini's placeholder so the request is not rejected.
 */
export function buildVertexRequest(body: OpenAIChatCompletionRequest, options: VertexRequestOptions): { request: Json; restored: number; placeholders: number } {
  const lastUser = body.messages.map((message) => message.role).lastIndexOf("user");
  let restored = 0;
  let placeholders = 0;
  const messages = body.messages.map((message, index): Json => {
    switch (message.role) {
      case "system":
      case "developer":
        return { role: "system", content: typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join("\n") };
      case "user":
        return { role: "user", content: typeof message.content === "string" ? message.content : contentParts(message.content, options.remoteImages), ...(message.name && { name: message.name }) };
      case "tool":
        return { role: "tool", tool_call_id: message.tool_call_id, content: typeof message.content === "string" ? message.content : contentParts(message.content, options.remoteImages) };
      case "assistant": {
        const text = assistantText(message.content);
        const calls = message.tool_calls?.map((call) => {
          const signature = signatureOf(call.extra_content) ?? options.signatures.get(toolSignatureKey(call.id));
          if (signature && !signatureOf(call.extra_content)) restored++;
          return { id: call.id, type: "function", function: call.function, ...(signature && { extra_content: withSignature(signature) }) };
        });
        if (calls?.length && index > lastUser && !calls.some((call) => call.extra_content)) {
          calls[0] = { ...calls[0]!, extra_content: withSignature(SKIP_SIGNATURE) };
          placeholders++;
        }
        const textSignature = signatureOf(message.extra_content) ?? (text ? options.signatures.get(textSignatureKey(text)) : undefined);
        if (textSignature && !signatureOf(message.extra_content)) restored++;
        return {
          role: "assistant", content: text,
          ...(calls?.length && { tool_calls: calls }),
          ...(textSignature && { extra_content: withSignature(textSignature) }),
        };
      }
    }
  });
  const request: Json = { model: options.model, messages, max_tokens: options.maxTokens };
  for (const key of FORWARDED_OPTIONS) {
    if (body[key] !== undefined) request[key] = body[key];
  }
  if (options.includeThoughts) {
    request.extra_body = { google: { thinking_config: { include_thoughts: true, ...(options.effort && { thinking_level: options.effort }) } } };
  } else if (options.effort) {
    request.reasoning_effort = options.effort;
  }
  if (options.stream) {
    request.stream = true;
    request.stream_options = { include_usage: true };
  }
  return { request, restored, placeholders };
}

/** Vertex's usage object: completion_tokens leaves out reasoning tokens, which completion_tokens_details reports. */
export interface VertexUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

export interface BilledUsage {
  /** Input billed at the input price: everything but the cache reads billed separately. */
  inputTokens: number;
  /** Answer and reasoning tokens. */
  outputTokens: number;
  cacheReadTokens: number;
}

const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/**
 * Usage in OpenAI's convention (completion_tokens includes reasoning, as
 * OpenAI and the Bedrock path report it), and the tokens to bill. Cached
 * input is billed at the cache-read price when the model has one, and as
 * input when it does not. Vertex reports no cache writes.
 */
export function vertexUsage(raw: VertexUsage | undefined, cacheReadPriced: boolean): { usage: OpenAIUsage; billed: BilledUsage } {
  const prompt = count(raw?.prompt_tokens);
  const cached = Math.min(count(raw?.prompt_tokens_details?.cached_tokens), prompt);
  const reasoning = count(raw?.completion_tokens_details?.reasoning_tokens);
  const output = count(raw?.completion_tokens) + reasoning;
  const usage: OpenAIUsage = {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: prompt + output,
    ...(reasoning > 0 && { completion_tokens_details: { reasoning_tokens: reasoning } }),
    ...(cached > 0 && {
      prompt_tokens_details: { cached_tokens: cached, cache_creation_tokens: 0, cache_write_tokens: 0, cache_write_5m_tokens: 0, cache_write_1h_tokens: 0 },
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    }),
  };
  const cacheReadTokens = cacheReadPriced ? cached : 0;
  return { usage, billed: { inputTokens: prompt - cacheReadTokens, outputTokens: output, cacheReadTokens } };
}

const FINISH_REASONS = new Set(["stop", "length", "tool_calls"]);

export function finishReason(value: unknown): FinishReason | null {
  if (value === null || value === undefined) return null;
  if (googleRefusal(value)) return "content_filter";
  return typeof value === "string" && FINISH_REASONS.has(value) ? value as FinishReason : "stop";
}

/** Whether Vertex marked a message or delta as holding thought summaries (`extra_content.google.thought`). */
export function isThought(extra: unknown): extra is Json {
  return isObject(extra) && isObject(extra.google) && extra.google.thought === true;
}

/** extra_content without the thought mark, which `reasoning_content` replaces; undefined when nothing is left. */
function withoutThoughtMark(extra: Json): Json | undefined {
  const { google, ...rest } = extra;
  const { thought: _thought, ...kept } = isObject(google) ? google : {};
  const result: Json = { ...rest, ...(Object.keys(kept).length > 0 && { google: kept }) };
  return Object.keys(result).length > 0 ? result : undefined;
}

const THOUGHT_BLOCK = /<think>\n?([\s\S]*?)\n?<\/think>\n*/g;

/**
 * The thought summaries and the answer of a complete (not streamed) message's
 * content, where Vertex puts each run of thoughts in `<think>` tags.
 */
export function splitThoughts(content: string): { reasoning: string; answer: string } {
  const thoughts: string[] = [];
  const answer = content.replace(THOUGHT_BLOCK, (_block, thought: string) => {
    if (thought.trim()) thoughts.push(thought.trim());
    return "";
  });
  return { reasoning: thoughts.join("\n\n"), answer };
}

/**
 * The message of a Vertex response choice as the client gets it: thought
 * summaries in `reasoning_content` and the answer in `content`, with the
 * signatures, so clients may send them back.
 */
export function responseMessage(message: unknown): Json & { content: string | null } {
  const value = isObject(message) ? message : {};
  let content = typeof value.content === "string" ? value.content : null;
  let reasoning = typeof value.reasoning_content === "string" ? value.reasoning_content : "";
  let extra = isObject(value.extra_content) ? value.extra_content : undefined;
  if (isThought(extra)) {
    if (content !== null) {
      const split = splitThoughts(content);
      reasoning = [reasoning, split.reasoning].filter(Boolean).join("\n\n");
      content = split.answer || null;
    }
    extra = withoutThoughtMark(extra);
  }
  return {
    role: "assistant",
    content,
    ...(typeof value.refusal === "string" && value.refusal && { refusal: value.refusal }),
    ...(reasoning && { reasoning_content: reasoning }),
    ...(Array.isArray(value.tool_calls) && value.tool_calls.length > 0 && { tool_calls: value.tool_calls }),
    ...(extra && { extra_content: extra }),
  };
}

/** A streamed Vertex delta as the client gets it: the text of a thought summary goes in `reasoning_content`. */
export function responseDelta(delta: unknown): Json {
  if (!isObject(delta)) return {};
  const { content, extra_content: extra, ...rest } = delta;
  if (!isThought(extra)) return delta;
  const kept = withoutThoughtMark(extra);
  return {
    ...rest,
    ...(typeof content === "string" && content && { reasoning_content: content }),
    ...(kept && { extra_content: kept }),
  };
}

/**
 * Turns the choice of each event of a Vertex stream into the choices the
 * client gets, each for a chunk of its own. The gateway asks for one answer,
 * so an event has one choice.
 */
export class StreamingChoices {
  /** The refusal the answer ended with. Only usage follows it, and its turn must not be sent back. */
  refusal: Refusal | null = null;
  private started = false;
  /** A refusal text that Google sends itself, held back so that the client gets it once, when the answer finishes. */
  private refusalText = "";

  convert(choice: Json): object[] {
    if (this.refusal) return [];
    const first = !this.started;
    this.started = true;
    const { refusal: text, ...delta } = responseDelta(choice.delta);
    if (typeof text === "string") this.refusalText += text;
    this.refusal = googleRefusal(choice.finish_reason, this.refusalText);
    if (!this.refusal) {
      const finish = finishReason(choice.finish_reason);
      return [{ index: 0, delta: finish && this.refusalText ? { ...delta, refusal: this.refusalText } : delta, finish_reason: finish, logprobs: null }];
    }
    // The refusal's own event can bring more text. A tool call in it is left out, since the client must not run it.
    const last = {
      ...(first && { role: "assistant", content: "" }),
      ...(delta.content ? { content: delta.content } : {}),
      ...(delta.reasoning_content ? { reasoning_content: delta.reasoning_content } : {}),
    };
    return [
      ...(Object.keys(last).length > 0 ? [{ index: 0, delta: last, finish_reason: null, logprobs: null }] : []),
      ...finishChoices("content_filter", this.refusal),
    ];
  }
}

/** Signatures of a response message, as the client gets it (see responseMessage), by lookup key. */
export function messageSignatures(message: unknown): Map<string, string> {
  const signatures = new Map<string, string>();
  if (!isObject(message)) return signatures;
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const signature = isObject(call) && typeof call.id === "string" ? signatureOf(call.extra_content) : undefined;
    if (signature) signatures.set(toolSignatureKey((call as { id: string }).id), signature);
  }
  const signature = signatureOf(message.extra_content);
  if (signature && typeof message.content === "string" && message.content) signatures.set(textSignatureKey(message.content), signature);
  return signatures;
}

/** Collects the signatures of a streamed response as its deltas arrive. The answer text leaves out thought summaries. */
export class StreamingSignatureCapture {
  private readonly toolIds = new Map<number, string>();
  private readonly toolSignatures = new Map<number, string>();
  private text = "";
  private textSignature: string | undefined;

  delta(delta: unknown): void {
    if (!isObject(delta)) return;
    if (typeof delta.content === "string" && !isThought(delta.extra_content)) this.text += delta.content;
    const signature = signatureOf(delta.extra_content);
    if (signature) this.textSignature = signature;
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      if (!isObject(call)) continue;
      const index = typeof call.index === "number" ? call.index : 0;
      if (typeof call.id === "string" && call.id) this.toolIds.set(index, call.id);
      const callSignature = signatureOf(call.extra_content);
      if (callSignature) this.toolSignatures.set(index, callSignature);
    }
  }

  finish(): Map<string, string> {
    const signatures = new Map<string, string>();
    for (const [index, signature] of this.toolSignatures) {
      const id = this.toolIds.get(index);
      if (id) signatures.set(toolSignatureKey(id), signature);
    }
    if (this.textSignature && this.text) signatures.set(textSignatureKey(this.text), this.textSignature);
    return signatures;
  }
}

/** Split an SSE byte stream into the payloads of its `data:` lines. */
export async function* sseData(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line === "") {
        if (data.length) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
  }
  buffer += decoder.decode();
  if (buffer.startsWith("data:")) data.push(buffer.slice(5).replace(/^ /, ""));
  if (data.length) yield data.join("\n");
}
