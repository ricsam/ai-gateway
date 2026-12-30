/**
 * Transform OpenAI Chat Completion requests to AWS Bedrock Converse format
 */
import type {
  ConverseCommandInput,
  ContentBlock,
  Message,
  SystemContentBlock,
  Tool,
  ToolChoice,
  ToolInputSchema,
  ToolResultContentBlock,
} from "@aws-sdk/client-bedrock-runtime";
import { decodeImageDataUrl, ImageInputError, imageUrlKind, type ResolvedImage } from "../images";
import type {
  OpenAIAssistantMessage,
  OpenAIChatCompletionRequest,
  OpenAIFunctionDefinition,
  OpenAIMessage,
  OpenAIContentPart,
  OpenAIToolChoice,
  OpenAIToolMessage,
} from "./types";

export interface TransformRequestOptions {
  /** Downloaded images for http(s) `image_url` URLs, keyed by URL. */
  remoteImages?: ReadonlyMap<string, ResolvedImage>;
  /** Whether the model takes Claude's own `tool_choice`, which can forbid tool calls (see buildTools). */
  claudeToolChoice?: boolean;
}

/**
 * Transform an OpenAI Chat Completion request to Bedrock Converse format
 */
export function transformRequest(body: OpenAIChatCompletionRequest, options: TransformRequestOptions = {}): ConverseCommandInput {
  // Extract system messages
  const systemBlocks = extractSystemMessages(body.messages);
  
  // Transform conversation messages
  const messages = transformMessages(body.messages, options);
  
  // Build inference config
  const inferenceConfig = buildInferenceConfig(body);
  
  return {
    modelId: body.model,
    messages,
    ...(systemBlocks.length > 0 && { system: systemBlocks }),
    ...(Object.keys(inferenceConfig).length > 0 && { inferenceConfig }),
    ...buildTools(body, messages, options.claudeToolChoice === true),
  };
}

/**
 * Extract system and developer messages into Bedrock system blocks
 */
function extractSystemMessages(messages: OpenAIMessage[]): SystemContentBlock[] {
  const systemBlocks: SystemContentBlock[] = [];
  
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      const texts = typeof msg.content === "string" ? [msg.content] : msg.content.map((part) => part.text);
      for (const text of texts) {
        // Skip system/developer messages with empty or blank content.
        // Bedrock rejects blank text fields in content blocks.
        if (!text || text.trim().length === 0) {
          console.warn("[OpenAI Transform] Skipping empty system/developer message");
          continue;
        }
        systemBlocks.push({ text });
      }
    }
  }
  
  return systemBlocks;
}

/**
 * Transform OpenAI messages to Bedrock Converse messages
 * Filters out system/developer messages (handled separately)
 * Consolidates consecutive same-role messages
 */
function transformMessages(messages: OpenAIMessage[], options: TransformRequestOptions): Message[] {
  const bedrockMessages: Message[] = [];
  
  for (const [index, msg] of messages.entries()) {
    // Skip system and developer messages (handled in extractSystemMessages)
    if (msg.role === "system" || msg.role === "developer") {
      continue;
    }
    
    if (msg.role === "user") {
      const contentBlocks = transformUserContent(msg.content, `messages[${index}].content`, options);
      bedrockMessages.push({
        role: "user",
        content: contentBlocks,
      });
    } else if (msg.role === "assistant") {
      const contentBlocks = transformAssistantContent(msg);
      // Skip assistant messages with no valid content blocks.
      // These are artifacts of canceled/interrupted streams persisted in
      // conversation history (e.g. content: null, no tool_calls).
      // Bedrock rejects messages with empty or blank content blocks.
      // The consolidateMessages pass below will merge any resulting
      // consecutive same-role messages.
      if (contentBlocks.length === 0) {
        console.warn("[OpenAI Transform] Skipping empty assistant message (likely from canceled stream)");
        continue;
      }
      bedrockMessages.push({
        role: "assistant",
        content: contentBlocks,
      });
    } else if (msg.role === "tool") {
      // Tool messages are wrapped in a user role with toolResult
      bedrockMessages.push({
        role: "user",
        content: [transformToolResult(msg, `messages[${index}].content`, options)],
      });
    }
  }
  
  // Consolidate consecutive same-role messages
  const consolidated = consolidateMessages(bedrockMessages);
  if (consolidated.length < bedrockMessages.length) {
    console.warn("[OpenAI Transform] Consolidated", bedrockMessages.length, "messages to", consolidated.length, "(same-role merge)");
  }
  return consolidated;
}

/**
 * Transform user message content to Bedrock content blocks
 */
function transformUserContent(content: string | OpenAIContentPart[], param: string, options: TransformRequestOptions): ContentBlock[] {
  if (typeof content === "string") {
    return [{ text: content }];
  }
  
  // Handle content parts array
  return content.map((part, index) => transformContentPart(part, `${param}[${index}]`, options));
}

/**
 * Transform a single content part to a Bedrock content block
 */
function transformContentPart(part: OpenAIContentPart, param: string, options: TransformRequestOptions): ContentBlock {
  if (part.type === "text") {
    return { text: part.text };
  }
  const image = resolveImage(part.image_url.url, `${param}.image_url.url`, options);
  return { image: { format: image.format, source: { bytes: image.bytes } } };
}

/**
 * Resolve an `image_url` to Bedrock image bytes. Data URLs are decoded inline;
 * http(s) URLs must already have been downloaded by the caller.
 */
function resolveImage(url: string, param: string, options: TransformRequestOptions): ResolvedImage {
  try {
    const kind = imageUrlKind(url);
    if (kind === "data") return decodeImageDataUrl(url);
    if (kind === "remote") {
      const image = options.remoteImages?.get(url);
      if (image) return image;
      throw new ImageInputError("Image URL was not downloaded; send the image as a base64 data URL", "invalid_image_url");
    }
    throw new ImageInputError("Image URL must be a base64 data URL or an http(s) URL", "invalid_image_url");
  } catch (error) {
    if (error instanceof ImageInputError) error.param ??= param;
    throw error;
  }
}

/**
 * Transform assistant message to Bedrock content blocks
 */
function transformAssistantContent(msg: Pick<OpenAIAssistantMessage, "content" | "tool_calls">): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  
  // Add text content if present
  if (typeof msg.content === "string") {
    if (msg.content) blocks.push({ text: msg.content });
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      const text = part.type === "text" ? part.text : part.refusal;
      if (text) blocks.push({ text });
    }
  }
  
  // Add tool use blocks if present
  if (msg.tool_calls) {
    for (const call of msg.tool_calls) {
      const input = parseToolArguments(call.function.arguments);
      if (input.failed) {
        console.warn("[OpenAI Transform] Failed to parse tool_call arguments for:", call.function.name);
      }
      
      blocks.push({
        toolUse: {
          toolUseId: call.id,
          name: call.function.name,
          input: input.value as ContentBlock.ToolUseMember["toolUse"]["input"],
        },
      });
    }
  }
  
  // If no content at all, return empty array.
  // The caller (transformMessages) will skip this message entirely.
  // Bedrock rejects ContentBlock objects with blank text fields, so we must
  // never produce { text: "" }. Empty assistant messages typically come from
  // canceled/interrupted streams that were persisted in conversation history.
  return blocks;
}

/**
 * Parse OpenAI tool-call arguments into a Bedrock toolUse input. Arguments that
 * are not valid JSON are kept as a raw string field so the call still round-trips.
 */
export function parseToolArguments(args: string): { value: unknown; failed: boolean } {
  try {
    return { value: JSON.parse(args), failed: false };
  } catch {
    return { value: { _raw: args }, failed: true };
  }
}

/**
 * Check if a value is a plain object (not array, null, or primitive)
 * Bedrock's json field only accepts objects, not primitives or arrays
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Transform a tool message to a Bedrock toolResult block
 */
function transformToolResult(msg: OpenAIToolMessage, param: string, options: TransformRequestOptions): ContentBlock {
  let resultBlocks: ToolResultContentBlock[];
  if (Array.isArray(msg.content)) {
    // Content parts may include images (a gateway extension, e.g. screenshots
    // returned by a tool), which Bedrock accepts inside tool results.
    resultBlocks = msg.content.map((part, index): ToolResultContentBlock => {
      if (part.type === "text") return { text: part.text };
      const image = resolveImage(part.image_url.url, `${param}[${index}].image_url.url`, options);
      return { image: { format: image.format, source: { bytes: image.bytes } } };
    });
    return { toolResult: { toolUseId: msg.tool_call_id, content: resultBlocks } };
  }

  // Try to parse content as JSON for structured results
  // Bedrock only accepts JSON objects in the json field, not primitives or arrays
  try {
    const parsed = JSON.parse(msg.content);
    if (isPlainObject(parsed)) {
      resultBlocks = [{ json: parsed } as ToolResultContentBlock];
    } else {
      // For arrays, primitives, or null - use text representation
      resultBlocks = [{ text: msg.content }];
    }
  } catch {
    resultBlocks = [{ text: msg.content }];
  }
  
  return {
    toolResult: {
      toolUseId: msg.tool_call_id,
      content: resultBlocks,
    },
  };
}

/**
 * Consolidate consecutive messages with the same role
 * Bedrock requires alternating user/assistant messages
 */
function consolidateMessages(messages: Message[]): Message[] {
  if (messages.length === 0) {
    return [];
  }
  
  const consolidated: Message[] = [];
  let currentRole: "user" | "assistant" | undefined = undefined;
  let currentContent: ContentBlock[] = [];
  
  for (const msg of messages) {
    const msgContent = Array.isArray(msg.content) ? msg.content : [];
    
    if (currentRole === undefined) {
      // First message
      currentRole = msg.role;
      currentContent = [...msgContent];
    } else if (currentRole === msg.role) {
      // Same role - merge content blocks
      currentContent = [...currentContent, ...msgContent];
    } else {
      // Different role - push current and start new
      consolidated.push({
        role: currentRole,
        content: currentContent,
      });
      currentRole = msg.role;
      currentContent = [...msgContent];
    }
  }
  
  // Push the last message
  if (currentRole !== undefined) {
    consolidated.push({
      role: currentRole,
      content: currentContent,
    });
  }
  
  return consolidated;
}

/**
 * Build inference config from OpenAI request parameters
 */
function buildInferenceConfig(body: OpenAIChatCompletionRequest): {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stopSequences?: string[];
} {
  const config: {
    maxTokens?: number;
    temperature?: number;
    topP?: number;
    stopSequences?: string[];
  } = {};
  
  if (body.max_tokens !== undefined) {
    config.maxTokens = body.max_tokens;
  }
  
  if (body.temperature !== undefined) {
    config.temperature = body.temperature;
  }
  
  if (body.top_p !== undefined) {
    config.topP = body.top_p;
  }
  
  if (body.stop !== undefined) {
    config.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  }
  
  return config;
}

/**
 * Build the tools, and the choice between them, from OpenAI tools and tool_choice.
 *
 * Bedrock refuses a conversation with tool calls that comes without tool
 * definitions, even if the model must not call a tool: because of `none`, or
 * because the client sends no tools, for which `none` is OpenAI's default.
 * Converse's toolChoice has no `none`, but Claude's own `tool_choice` has, and
 * goes with the tools. They stay as the client sent them, so the request starts
 * like the conversation's others and gets Claude's earlier reasoning back. It
 * also reads their whole prompt cache, as measured on Claude Haiku, Sonnet and
 * Opus 5.5, although Anthropic documents that a changed tool_choice misses the
 * cached messages. When the client sends no tools, the called ones are defined
 * by their names.
 *
 * The field is Claude's alone. Other models get tools only where Bedrock requires
 * them, and may then call one in spite of `none`.
 */
function buildTools(
  body: OpenAIChatCompletionRequest,
  messages: Message[],
  claudeToolChoice: boolean,
): Pick<ConverseCommandInput, "toolConfig" | "additionalModelRequestFields"> {
  const offered = (body.tools ?? []).map((tool) => tool.function);
  if (offered.length > 0 && body.tool_choice !== "none") {
    const toolChoice = converseToolChoice(body.tool_choice);
    return { toolConfig: { tools: offered.map(toolDefinition), ...(toolChoice && { toolChoice }) } };
  }

  // The model must not call a tool.
  const called = [...new Set(messages.flatMap(({ content }) => content ?? []).flatMap((block) => block.toolUse?.name ?? []))];
  const functions = offered.length > 0 ? offered : called.map((name) => ({ name }));
  if (claudeToolChoice && functions.length > 0) {
    return { toolConfig: { tools: functions.map(toolDefinition) }, additionalModelRequestFields: { tool_choice: { type: "none" } } };
  }
  return called.length > 0 ? { toolConfig: { tools: functions.map(toolDefinition) } } : {};
}

/** A tool definition for Bedrock, which requires a schema. OpenAI's may leave it out, for a function without parameters. */
function toolDefinition({ name, description, parameters }: OpenAIFunctionDefinition): Tool {
  return { toolSpec: { name, description, inputSchema: { json: parameters ?? { type: "object", properties: {} } } as ToolInputSchema } };
}

/** Converse's tool choice, or undefined for its default, which lets the model decide. */
function converseToolChoice(choice: OpenAIToolChoice | undefined): ToolChoice | undefined {
  if (choice === "required") return { any: {} };
  if (typeof choice === "object" && choice.type === "function") return { tool: { name: choice.function.name } };
  return undefined;
}
