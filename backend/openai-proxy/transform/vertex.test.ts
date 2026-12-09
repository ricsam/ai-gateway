import { describe, expect, test } from "bun:test";
import {
  buildVertexRequest, finishReason, messageSignatures, signatureLookupKeys, SKIP_SIGNATURE, sseData, StreamingSignatureCapture,
  textSignatureKey, toolSignatureKey, vertexUsage,
} from "./vertex";
import { validateChatCompletionRequest } from "./validate";
import type { OpenAIChatCompletionRequest } from "./types";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function request(body: Record<string, unknown>): OpenAIChatCompletionRequest {
  return validateChatCompletionRequest({ model: "gemini", ...body });
}

const toolTurn = (signature?: string) => ({
  role: "assistant", content: null,
  tool_calls: [
    { id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Paris\"}" }, ...(signature && { extra_content: { google: { thought_signature: signature } } }) },
    { id: "call_2", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Rome\"}" } },
  ],
});
const toolResults = [
  { role: "tool", tool_call_id: "call_1", content: "Sunny" },
  { role: "tool", tool_call_id: "call_2", content: "Rain" },
];

describe("buildVertexRequest", () => {
  const options = { model: "google/gemini-4-neon", maxTokens: 1000, stream: false, signatures: new Map<string, string>() };

  test("sets the model, output limit, effort and forwarded options, and drops others", () => {
    const { request: built } = buildVertexRequest(request({
      messages: [{ role: "developer", content: "Be brief" }, { role: "user", content: "Hi" }],
      temperature: 0.5, stop: ["x"], tool_choice: "auto", user: "u1", web_search_options: {}, extra_body: { google: {} },
    }), { ...options, effort: "high" });
    expect(built).toEqual({
      model: "google/gemini-4-neon", max_tokens: 1000, reasoning_effort: "high", temperature: 0.5, stop: ["x"], tool_choice: "auto",
      messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "Hi" }],
    });
  });

  test("asks for usage when streaming", () => {
    const { request: built } = buildVertexRequest(request({ messages: [{ role: "user", content: "Hi" }] }), { ...options, stream: true });
    expect(built).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  test("puts stored signatures back on tool calls and answers", () => {
    const body = request({ messages: [
      { role: "user", content: "Weather?" }, toolTurn(), ...toolResults,
      { role: "assistant", content: "Sunny in Paris." }, { role: "user", content: "Thanks" },
    ] });
    expect(signatureLookupKeys(body.messages)).toEqual([toolSignatureKey("call_1"), toolSignatureKey("call_2"), textSignatureKey("Sunny in Paris.")]);
    const signatures = new Map([[toolSignatureKey("call_1"), "sig-tool"], [textSignatureKey("Sunny in Paris."), "sig-text"]]);
    const { request: built, restored, placeholders } = buildVertexRequest(body, { ...options, signatures });
    const messages = built.messages as Array<Record<string, any>>;
    expect(messages[1]!.tool_calls[0].extra_content).toEqual({ google: { thought_signature: "sig-tool" } });
    expect(messages[1]!.tool_calls[1].extra_content).toBeUndefined();
    expect(messages[4]!.extra_content).toEqual({ google: { thought_signature: "sig-text" } });
    expect({ restored, placeholders }).toEqual({ restored: 2, placeholders: 0 });
  });

  test("keeps signatures the client sent", () => {
    const body = request({ messages: [{ role: "user", content: "Weather?" }, toolTurn("client-sig"), ...toolResults] });
    expect(signatureLookupKeys(body.messages)).toEqual([toolSignatureKey("call_2")]);
    const { request: built } = buildVertexRequest(body, { ...options, signatures: new Map([[toolSignatureKey("call_1"), "stored"]]) });
    expect((built.messages as any[])[1].tool_calls[0].extra_content.google.thought_signature).toBe("client-sig");
  });

  test("sends the placeholder for an unsigned tool turn after the last user message only", () => {
    const body = request({ messages: [
      { role: "user", content: "Weather?" }, toolTurn(), ...toolResults,
      { role: "user", content: "And tomorrow?" }, toolTurn(), ...toolResults,
    ] });
    const { request: built, placeholders } = buildVertexRequest(body, options);
    const messages = built.messages as any[];
    expect(messages[1].tool_calls[0].extra_content).toBeUndefined();
    expect(messages[5].tool_calls[0].extra_content).toEqual({ google: { thought_signature: SKIP_SIGNATURE } });
    expect(messages[5].tool_calls[1].extra_content).toBeUndefined();
    expect(placeholders).toBe(1);
  });

  test("sends images as data URLs of the type their content shows", () => {
    const body = request({ messages: [{ role: "user", content: [
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${PNG}`, detail: "low" } },
      { type: "image_url", image_url: { url: "https://example.com/a.png" } },
    ] }] });
    const remoteImages = new Map([["https://example.com/a.png", { format: "png" as const, bytes: new Uint8Array(Buffer.from(PNG, "base64")) }]]);
    const { request: built } = buildVertexRequest(body, { ...options, remoteImages });
    expect((built.messages as any[])[0].content).toEqual([
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}`, detail: "low" } },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
    ]);
  });
});

describe("vertexUsage", () => {
  const raw = { prompt_tokens: 22169, completion_tokens: 23, prompt_tokens_details: { cached_tokens: 20112 }, completion_tokens_details: { reasoning_tokens: 161 } };

  test("reports output with reasoning and bills cache reads at their price", () => {
    const { usage, billed } = vertexUsage(raw, true);
    expect(usage).toMatchObject({ prompt_tokens: 22169, completion_tokens: 184, total_tokens: 22353, completion_tokens_details: { reasoning_tokens: 161 }, prompt_tokens_details: { cached_tokens: 20112 } });
    expect(billed).toEqual({ inputTokens: 2057, outputTokens: 184, cacheReadTokens: 20112 });
  });

  test("bills cached tokens as input when the model has no cache read price", () => {
    expect(vertexUsage(raw, false).billed).toEqual({ inputTokens: 22169, outputTokens: 184, cacheReadTokens: 0 });
  });

  test("treats missing usage as zero", () => {
    expect(vertexUsage(undefined, true)).toEqual({ usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, billed: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } });
  });
});

describe("signatures of responses", () => {
  test("messageSignatures keys tool calls by ID and answers by text", () => {
    const signatures = messageSignatures({
      content: "Done", extra_content: { google: { thought_signature: "a" } },
      tool_calls: [{ id: "call_9", extra_content: { google: { thought_signature: "b" } } }, { id: "call_10" }],
    });
    expect(signatures).toEqual(new Map([[toolSignatureKey("call_9"), "b"], [textSignatureKey("Done"), "a"]]));
  });

  test("StreamingSignatureCapture follows tool call indexes and the answer text", () => {
    const capture = new StreamingSignatureCapture();
    capture.delta({ tool_calls: [{ index: 0, id: "call_1", extra_content: { google: { thought_signature: "t" } } }] });
    capture.delta({ tool_calls: [{ index: 1, id: "call_2" }] });
    capture.delta({ content: "Hello " });
    capture.delta({ content: "world", extra_content: { google: { thought_signature: "x" } } });
    expect(capture.finish()).toEqual(new Map([[toolSignatureKey("call_1"), "t"], [textSignatureKey("Hello world"), "x"]]));
  });
});

test("finishReason keeps OpenAI's reasons and maps others to stop", () => {
  expect(finishReason("tool_calls")).toBe("tool_calls");
  expect(finishReason("MALFORMED_FUNCTION_CALL")).toBe("stop");
  expect(finishReason(undefined)).toBeNull();
});

test("sseData splits events across chunk boundaries", async () => {
  const encoder = new TextEncoder();
  const parts = ["data: {\"a\":", "1}\n\n: comment\n\ndata: [DO", "NE]\n\n"];
  const stream = new ReadableStream<Uint8Array>({ start(controller) { for (const part of parts) controller.enqueue(encoder.encode(part)); controller.close(); } });
  const events: string[] = [];
  for await (const data of sseData(stream)) events.push(data);
  expect(events).toEqual(["{\"a\":1}", "[DONE]"]);
});
