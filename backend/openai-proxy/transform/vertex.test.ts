import { describe, expect, test } from "bun:test";
import {
  buildVertexRequest, finishReason, messageSignatures, responseDelta, responseMessage, signatureLookupKeys, SKIP_SIGNATURE, splitThoughts, sseData,
  StreamingChoices, StreamingSignatureCapture, textSignatureKey, toolSignatureKey, vertexUsage,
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

  test("asks Gemini for thought summaries, with the level in its thinking_config instead of reasoning_effort", () => {
    const body = request({
      messages: [{ role: "user", content: "Hi" }],
      extra_body: { google: { thought_tag_marker: "think", thinking_config: { include_thoughts: false, thinking_budget: 1 } } },
    });
    const { request: built } = buildVertexRequest(body, { ...options, effort: "xhigh", includeThoughts: true });
    expect(built).toEqual({
      model: "google/gemini-4-neon", max_tokens: 1000, messages: [{ role: "user", content: "Hi" }],
      extra_body: { google: { thinking_config: { include_thoughts: true, thinking_level: "xhigh" } } },
    });
    // Without a level, Gemini thinks at its default and still summarizes.
    expect(buildVertexRequest(body, { ...options, includeThoughts: true }).request.extra_body)
      .toEqual({ google: { thinking_config: { include_thoughts: true } } });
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

  test("the answer text of a stream leaves out thought summaries", () => {
    const deltas = [
      { role: "assistant", content: "**Checking**\n\nIt factors as 7 × 13.\n\n", extra_content: { google: { thought: true } } },
      { role: "assistant", content: "No, 91 is not prime." },
      { role: "assistant", content: "", extra_content: { google: { thought_signature: "x" } } },
    ];
    for (const convert of [false, true]) {
      const capture = new StreamingSignatureCapture();
      for (const delta of deltas) capture.delta(convert ? responseDelta(delta) : delta);
      expect(capture.finish()).toEqual(new Map([[textSignatureKey("No, 91 is not prime."), "x"]]));
    }
  });
});

describe("thought summaries", () => {
  // As Vertex returns them, with include_thoughts and without a thought_tag_marker.
  const thought = "**Counting the r's**\n\nI spell it out: s-t-r-a-w-b-e-r-r-y. That's three.\n\n ";

  test("a complete message's <think> block becomes reasoning_content, and its signature is keyed by the answer", () => {
    const message = responseMessage({
      role: "assistant", content: `<think>\n${thought}\n</think>\n\nThere are 3.`,
      extra_content: { google: { thought: true, thought_signature: "sig" } },
    });
    expect(message).toEqual({
      role: "assistant", content: "There are 3.", reasoning_content: "**Counting the r's**\n\nI spell it out: s-t-r-a-w-b-e-r-r-y. That's three.",
      extra_content: { google: { thought_signature: "sig" } },
    });
    expect(messageSignatures(message)).toEqual(new Map([[textSignatureKey("There are 3."), "sig"]]));
  });

  test("a tool call turn keeps its calls and has no answer text", () => {
    const call = { id: "call_1", type: "function", function: { name: "record_answer", arguments: "{\"n\":40}" }, extra_content: { google: { thought_signature: "t" } } };
    const message = responseMessage({ role: "assistant", content: "<think>\nI'll record 40.\n\n\n</think>\n\n", extra_content: { google: { thought: true } }, tool_calls: [call] });
    expect(message).toEqual({ role: "assistant", content: null, reasoning_content: "I'll record 40.", tool_calls: [call] });
  });

  test("messages without thoughts are unchanged, also when the answer shows tags", () => {
    const answer = { role: "assistant", content: "Wrap it in <think>…</think> tags.", extra_content: { google: { thought_signature: "s" } } };
    expect(responseMessage(answer)).toEqual(answer);
    expect(responseMessage({ content: null })).toEqual({ role: "assistant", content: null });
  });

  test("splitThoughts takes every <think> block out of the answer", () => {
    expect(splitThoughts("<think>\nFirst\n</think>\n\nPart one. <think>\nSecond\n</think>\n\nPart two.")).toEqual({ reasoning: "First\n\nSecond", answer: "Part one. Part two." });
    expect(splitThoughts("No thoughts.")).toEqual({ reasoning: "", answer: "No thoughts." });
  });

  test("a streamed thought becomes a reasoning_content delta; other deltas pass through", () => {
    expect(responseDelta({ role: "assistant", content: thought, extra_content: { google: { thought: true } } }))
      .toEqual({ role: "assistant", reasoning_content: thought });
    expect(responseDelta({ role: "assistant", content: "", extra_content: { google: { thought: true, thought_signature: "s" } } }))
      .toEqual({ role: "assistant", extra_content: { google: { thought_signature: "s" } } });
    const answer = { role: "assistant", content: "There are 3." };
    expect(responseDelta(answer)).toBe(answer);
    expect(responseDelta(undefined)).toEqual({});
  });
});

test("finishReason keeps OpenAI's reasons, drops Gemini's after content_filter, and maps others to stop", () => {
  expect(finishReason("tool_calls")).toBe("tool_calls");
  for (const blocked of ["content_filter", "content_filter: OTHER", "content_filter:SAFETY", "CONTENT_FILTER: PROHIBITED_CONTENT"]) {
    expect(finishReason(blocked)).toBe("content_filter");
  }
  expect(finishReason("MALFORMED_FUNCTION_CALL")).toBe("stop");
  expect(finishReason(undefined)).toBeNull();
});

describe("StreamingChoices", () => {
  const convert = (...choices: Record<string, unknown>[]) => {
    const stream = new StreamingChoices();
    return { choices: choices.map((choice) => stream.convert(choice)), refusal: stream.refusal };
  };
  const PROVIDER_TEXT = "The model provider's safety check stopped this response.";
  const chunk = (delta: Record<string, unknown>) => ({ index: 0, delta, finish_reason: null, logprobs: null });
  const finish = (category: string | null, explanation: string | null = null) =>
    ({ index: 0, delta: {}, finish_reason: "content_filter", logprobs: null, stop_details: { type: "refusal", category, explanation } });

  test("passes an answer's deltas on, thought summaries as reasoning", () => {
    const call = { index: 0, id: "call_1", type: "function", function: { name: "f", arguments: "{}" } };
    expect(convert(
      { index: 0, delta: { role: "assistant", content: "Hm.", extra_content: { google: { thought: true } } } },
      { index: 0, delta: { role: "assistant", content: "Hi" } },
      { index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" },
    )).toEqual({
      choices: [
        [chunk({ role: "assistant", reasoning_content: "Hm." })],
        [chunk({ role: "assistant", content: "Hi" })],
        [{ ...chunk({ role: "assistant", tool_calls: [call] }), finish_reason: "tool_calls" }],
      ],
      refusal: null,
    });
  });

  test("a prompt Google blocks has no delta: the stream still starts with the role", () => {
    // As Google's OpenAI-compatible endpoint sends it.
    expect(convert({ finish_reason: "content_filter: OTHER", index: 0 })).toEqual({
      choices: [[chunk({ role: "assistant", content: "" }), chunk({ refusal: PROVIDER_TEXT }), finish("other")]],
      refusal: { text: PROVIDER_TEXT, details: { type: "refusal", category: "other", explanation: null }, category: "other" },
    });
  });

  test("keeps the text that comes with the refusal, but not a tool call, and ends there", () => {
    expect(convert(
      { index: 0, delta: { role: "assistant", content: "First, " } },
      { index: 0, delta: { role: "assistant", content: "mix", tool_calls: [{ index: 0, id: "call_1" }] }, finish_reason: "content_filter:SAFETY" },
      { index: 0, delta: { role: "assistant", content: "" }, finish_reason: "content_filter:SAFETY" },
    ).choices).toEqual([
      [chunk({ role: "assistant", content: "First, " })],
      [chunk({ content: "mix" }), chunk({ refusal: PROVIDER_TEXT }), finish("safety")],
      [],
    ]);
    expect(convert({ delta: { content: "Hi" } }, { delta: { role: "assistant", content: "" }, finish_reason: "content_filter" }).choices[1])
      .toEqual([chunk({ refusal: PROVIDER_TEXT }), finish(null)]);
  });

  test("sends a refusal text of Google's once, as the text and the explanation", () => {
    expect(convert(
      { delta: { role: "assistant", refusal: "I can't " } },
      { delta: { refusal: "help with that." }, finish_reason: "content_filter: PROHIBITED_CONTENT" },
    ).choices).toEqual([
      [chunk({ role: "assistant" })],
      [chunk({ refusal: "I can't help with that." }), finish("prohibited_content", "I can't help with that.")],
    ]);
    // The model's own words, without a safety stop, as OpenAI's structured outputs return them.
    expect(convert({ delta: { role: "assistant", refusal: "I can't." } }, { delta: {}, finish_reason: "stop" })).toEqual({
      choices: [[chunk({ role: "assistant" })], [{ ...chunk({ refusal: "I can't." }), finish_reason: "stop" }]],
      refusal: null,
    });
    expect(responseMessage({ content: null, refusal: "I can't." })).toEqual({ role: "assistant", content: null, refusal: "I can't." });
  });
});

test("sseData splits events across chunk boundaries", async () => {
  const encoder = new TextEncoder();
  const parts = ["data: {\"a\":", "1}\n\n: comment\n\ndata: [DO", "NE]\n\n"];
  const stream = new ReadableStream<Uint8Array>({ start(controller) { for (const part of parts) controller.enqueue(encoder.encode(part)); controller.close(); } });
  const events: string[] = [];
  for await (const data of sseData(stream)) events.push(data);
  expect(events).toEqual(["{\"a\":1}", "[DONE]"]);
});
