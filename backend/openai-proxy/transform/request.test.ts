import { describe, expect, test } from "bun:test";
import { ImageInputError, type ResolvedImage } from "../images";
import { transformRequest } from "./request";
import type { OpenAIMessage, OpenAITool, OpenAIToolChoice } from "./types";

const base = { model: "bedrock-model" } as const;
// 1x1 transparent PNG.
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_BYTES = Uint8Array.from(Buffer.from(PNG_BASE64, "base64"));
const bytesOf = (block: unknown) => Buffer.from((block as { image: { source: { bytes: Uint8Array } } }).image.source.bytes);

describe("OpenAI to Bedrock request transformation", () => {
  test("separates system instructions and maps inference controls", () => {
    const result = transformRequest({
      ...base,
      messages: [
        { role: "system", content: "Be concise" },
        { role: "user", content: "Hello" },
      ],
      max_tokens: 200,
      temperature: 0.2,
      top_p: 0.8,
      stop: ["done"],
    });

    expect(result.system).toEqual([{ text: "Be concise" }]);
    expect(result.messages).toEqual([{ role: "user", content: [{ text: "Hello" }] }]);
    expect(result.inferenceConfig).toEqual({
      maxTokens: 200,
      temperature: 0.2,
      topP: 0.8,
      stopSequences: ["done"],
    });
  });

  test("maps tools, forced tool choice, calls, and results", () => {
    const result = transformRequest({
      ...base,
      messages: [
        { role: "user", content: "Weather?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call-1",
            type: "function",
            function: { name: "weather", arguments: '{"city":"Stockholm"}' },
          }],
        },
        { role: "tool", tool_call_id: "call-1", content: '{"temperature":18}' },
      ],
      tools: [{
        type: "function",
        function: {
          name: "weather",
          description: "Get weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      }],
      tool_choice: { type: "function", function: { name: "weather" } },
    });

    expect(result.toolConfig?.toolChoice).toEqual({ tool: { name: "weather" } });
    expect(result.toolConfig?.tools).toHaveLength(1);
    expect(result.messages?.[1]?.content?.[0]).toEqual({
      toolUse: { toolUseId: "call-1", name: "weather", input: { city: "Stockholm" } },
    });
    expect(result.messages?.[2]?.content?.[0]).toEqual({
      toolResult: { toolUseId: "call-1", content: [{ json: { temperature: 18 } }] },
    });
  });

  test("decodes image data URLs using the detected image format", () => {
    const result = transformRequest({
      ...base,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image_url", image_url: { url: `data:image/jpeg;base64,${PNG_BASE64}`, detail: "high" } },
        ],
      }],
    });
    const [text, image] = result.messages?.[0]?.content ?? [];
    expect(text).toEqual({ text: "What is this?" });
    expect((image as { image: { format: string } }).image.format).toBe("png");
    expect(bytesOf(image).equals(Buffer.from(PNG_BYTES))).toBe(true);
  });

  test("uses downloaded images for http(s) URLs and reports undownloaded URLs with their parameter", () => {
    const remoteImages = new Map<string, ResolvedImage>([["https://example.com/cat.webp", { format: "webp", bytes: new Uint8Array([1, 2, 3]) }]]);
    const request = {
      ...base,
      messages: [{ role: "user" as const, content: [{ type: "image_url" as const, image_url: { url: "https://example.com/cat.webp" } }] }],
    };
    const result = transformRequest(request, { remoteImages });
    expect(result.messages?.[0]?.content?.[0]).toEqual({ image: { format: "webp", source: { bytes: new Uint8Array([1, 2, 3]) } } });

    const error = (() => { try { transformRequest(request); } catch (reason) { return reason; } })();
    expect(error).toBeInstanceOf(ImageInputError);
    expect((error as ImageInputError).param).toBe("messages[0].content[0].image_url.url");
  });

  test("rejects invalid image data with the offending parameter", () => {
    const error = (() => {
      try {
        transformRequest({ ...base, messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Hello" },
          { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: "data:image/png;base64,bm90IGFuIGltYWdl" } }] },
        ] });
      } catch (reason) { return reason; }
    })();
    expect(error).toBeInstanceOf(ImageInputError);
    expect((error as ImageInputError).param).toBe("messages[2].content[1].image_url.url");
  });

  test("maps tool results with images and text parts", () => {
    const result = transformRequest({
      ...base,
      messages: [
        { role: "user", content: "Take a screenshot" },
        { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "screenshot", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call-1", content: [
          { type: "text", text: "Captured" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
        ] },
      ],
    });
    const toolResult = (result.messages?.[2]?.content?.[0] as { toolResult: { toolUseId: string; content: unknown[] } }).toolResult;
    expect(toolResult.toolUseId).toBe("call-1");
    expect(toolResult.content[0]).toEqual({ text: "Captured" });
    expect((toolResult.content[1] as { image: { format: string } }).image.format).toBe("png");
  });

  test("accepts text-part arrays for system, developer, and assistant messages", () => {
    const result = transformRequest({
      ...base,
      messages: [
        { role: "system", content: [{ type: "text", text: "Rule one" }, { type: "text", text: " " }, { type: "text", text: "Rule two" }] },
        { role: "developer", content: [{ type: "text", text: "Be brief" }] },
        { role: "user", content: "Hi" },
        { role: "assistant", content: [{ type: "text", text: "Hello" }, { type: "refusal", refusal: "" }] },
        { role: "user", content: "Bye" },
      ],
    });
    expect(result.system).toEqual([{ text: "Rule one" }, { text: "Rule two" }, { text: "Be brief" }]);
    expect(result.messages?.[1]).toEqual({ role: "assistant", content: [{ text: "Hello" }] });
  });
});

describe("tools and tool choice", () => {
  const tool = (name: string, parameters?: Record<string, unknown>): OpenAITool => ({ type: "function", function: { name, description: `Runs ${name}`, parameters } });
  const CITY = { type: "object", properties: { city: { type: "string" } } };
  const EMPTY = { type: "object", properties: {} };
  const TOOLS = [tool("weather", CITY), tool("now")];
  /** The definitions Bedrock gets for TOOLS, whatever the tool choice is. */
  const DEFINED = [
    { toolSpec: { name: "weather", description: "Runs weather", inputSchema: { json: CITY } } },
    { toolSpec: { name: "now", description: "Runs now", inputSchema: { json: EMPTY } } },
  ];
  const calling = (...names: string[]): OpenAIMessage[] => [
    { role: "assistant", content: null, tool_calls: names.map((name) => ({ id: `call-${name}`, type: "function", function: { name, arguments: "{}" } })) },
    ...names.map((name): OpenAIMessage => ({ role: "tool", tool_call_id: `call-${name}`, content: "ok" })),
  ];
  const QUESTION: OpenAIMessage = { role: "user", content: "Weather?" };
  const WITH_CALLS = [QUESTION, ...calling("weather"), ...calling("now", "weather"), QUESTION];
  const NONE = { tool_choice: { type: "none" } };
  /** What the request says about tools. */
  function sent(messages: OpenAIMessage[], options: { tools?: OpenAITool[]; choice?: OpenAIToolChoice; claude: boolean }) {
    const { toolConfig, additionalModelRequestFields } = transformRequest({ ...base, messages, tools: options.tools, tool_choice: options.choice }, { claudeToolChoice: options.claude });
    return { toolConfig, additionalModelRequestFields } as unknown;
  }

  for (const claude of [true, false]) {
    test(`a choice that allows tool calls goes in Converse's own field (claude=${claude})`, () => {
      const choices: Array<[OpenAIToolChoice | undefined, object]> = [
        [undefined, {}],
        ["auto", {}],
        ["required", { toolChoice: { any: {} } }],
        [{ type: "function", function: { name: "now" } }, { toolChoice: { tool: { name: "now" } } }],
      ];
      for (const messages of [[QUESTION], WITH_CALLS]) for (const [choice, toolChoice] of choices) {
        expect(sent(messages, { tools: TOOLS, choice, claude })).toEqual({ toolConfig: { tools: DEFINED, ...toolChoice } });
      }
    });

    test(`a conversation without tools and tool calls says nothing about them (claude=${claude})`, () => {
      for (const tools of [undefined, []]) for (const choice of [undefined, "auto", "none"] as const) {
        expect(sent([QUESTION], { tools, choice, claude })).toEqual({});
      }
    });
  }

  test("none keeps the tools and tells Claude not to call them, with or without earlier calls", () => {
    for (const messages of [[QUESTION], WITH_CALLS]) {
      expect(sent(messages, { tools: TOOLS, choice: "none", claude: true })).toEqual({ toolConfig: { tools: DEFINED }, additionalModelRequestFields: NONE });
    }
  });

  test("none gives other models the tools only where Bedrock requires them", () => {
    expect(sent([QUESTION], { tools: TOOLS, choice: "none", claude: false })).toEqual({});
    expect(sent(WITH_CALLS, { tools: TOOLS, choice: "none", claude: false })).toEqual({ toolConfig: { tools: DEFINED } });
  });

  test("a conversation with tool calls but no tools defines the called ones by name, once each, and must not call them", () => {
    const called = ["weather", "now"].map((name) => ({ toolSpec: { name, inputSchema: { json: EMPTY } } }));
    for (const tools of [undefined, []]) for (const choice of [undefined, "auto", "none"] as const) {
      expect(sent(WITH_CALLS, { tools, choice, claude: true })).toEqual({ toolConfig: { tools: called }, additionalModelRequestFields: NONE });
      expect(sent(WITH_CALLS, { tools, choice, claude: false })).toEqual({ toolConfig: { tools: called } });
    }
  });
});
