import { describe, expect, test } from "bun:test";
import { bedrockRefusal, finishChoices, googleRefusal, isOutput, loggedCategory, refusedMessage, unbilledRefusal, withNote, withStopDetails } from "./refusal";
import { mapStopReason } from "./utils";

const EXPLANATION = "This request was declined because it could enable cyber harm.";
const CYBER = { type: "refusal", category: "cyber", explanation: EXPLANATION } as const;
const PROVIDER_TEXT = "The model provider's safety check stopped this response.";
const UNEXPLAINED = { text: PROVIDER_TEXT, details: { type: "refusal", category: null, explanation: null } };
const CLAUDE = { modelId: "eu.anthropic.claude-opus-5-5", reasoningMode: "auto" };
const NOVA = { modelId: "us.amazon.nova-2-lite-v1:0", reasoningMode: "auto" };

describe("Bedrock refusals", () => {
  test("read stop_details where Converse and where ConverseStream return them", () => {
    const refusal = { text: EXPLANATION, details: CYBER, category: "cyber" };
    expect(bedrockRefusal("content_filtered", { stop_details: CYBER })).toEqual(refusal);
    expect(bedrockRefusal("content_filtered", { delta: { stop_details: CYBER } })).toEqual(refusal);
    expect(bedrockRefusal("content_filtered", { stop_details: null, delta: { stop_details: CYBER } })).toEqual(refusal);
    // Anthropic's other fields, such as a fallback credit token, stay in the gateway.
    expect(bedrockRefusal("content_filtered", { stop_details: { ...CYBER, fallback_credit_token: "token" } })).toEqual(refusal);
    // Claude's own name for the stop reason, in case Bedrock passes it on.
    expect(bedrockRefusal("refusal", { stop_details: CYBER })).toEqual(refusal);
    expect(mapStopReason("refusal")).toBe("content_filter");
  });

  test("have a text of the gateway's when the provider explains nothing", () => {
    const uncategorized = [
      undefined, null, "junk", {}, { stop_details: null }, { delta: null }, { delta: { stop_details: null } }, { stop_details: "junk" },
      { stop_details: { type: "refusal" } },
      { stop_details: { type: "refusal", category: "", explanation: " " } },
      { stop_details: { type: "refusal", category: 7, explanation: {} } },
    ];
    for (const fields of uncategorized) expect(bedrockRefusal("content_filtered", fields)).toEqual({ ...UNEXPLAINED, category: undefined } as never);
    // Claude's null category says something: the refusal fits none of the named ones.
    expect(bedrockRefusal("content_filtered", { stop_details: { type: "refusal", category: null, explanation: null } })).toEqual({ ...UNEXPLAINED, category: null } as never);
    expect(bedrockRefusal("content_filtered", { stop_details: { type: "refusal", category: "bio" } }))
      .toEqual({ text: PROVIDER_TEXT, details: { type: "refusal", category: "bio", explanation: null }, category: "bio" });
  });

  test("tell the customer's own guardrail from the provider's safety check", () => {
    expect(bedrockRefusal("guardrail_intervened", { stop_details: CYBER })).toEqual({
      text: "An Amazon Bedrock guardrail stopped this response.",
      details: { type: "refusal", category: "guardrail", explanation: null },
      category: "guardrail",
    });
  });

  test("come from the stop reason only", () => {
    for (const reason of ["end_turn", "tool_use", "max_tokens", "stop_sequence", "model_context_window_exceeded", undefined]) {
      expect(bedrockRefusal(reason, { stop_details: CYBER })).toBeNull();
    }
  });
});

describe("unbilledRefusal", () => {
  const refused = (category?: unknown) => bedrockRefusal("content_filtered", { stop_details: { type: "refusal", ...(category !== undefined && { category }) } });
  const note = (params: Partial<Parameters<typeof unbilledRefusal>[0]>) =>
    unbilledRefusal({ refusal: refused("cyber"), model: CLAUDE, hasOutput: false, outputTokens: 0, ...params });

  test("is a refusal before any output, in a category that Anthropic doesn't bill", () => {
    for (const category of ["cyber", "cryptanalysis", "general_harms"]) {
      expect(note({ refusal: refused(category) })).toBe(`Not charged: refused before any output (${category}).`);
    }
    expect(note({ refusal: refused(null) })).toBe("Not charged: refused before any output.");
    // Empty content can come with one output token.
    expect(note({ outputTokens: 1 })).toBe("Not charged: refused before any output (cyber).");
  });

  test("is no other response", () => {
    for (const category of ["bio", "frontier_llm", "reasoning_extraction", "new_category", "Cyber", "", undefined]) expect(note({ refusal: refused(category) })).toBeNull();
    expect(note({ hasOutput: true })).toBeNull();
    expect(note({ outputTokens: 2 })).toBeNull();
    expect(note({ refusal: null })).toBeNull();
    expect(note({ model: NOVA })).toBeNull();
    expect(note({ refusal: bedrockRefusal("guardrail_intervened", { stop_details: CYBER }) })).toBeNull();
  });

  test("goes by any content but an empty text, in Converse's and in Claude's own form", () => {
    for (const block of [
      { text: "Hi" }, { text: " " }, { toolUse: { toolUseId: "1", name: "f", input: {} } }, { reasoningContent: { text: "" } }, { reasoningContent: { signature: "s" } },
      { type: "text_delta", text: "Hi" }, { type: "tool_use", id: "1", name: "f", input: {} }, { type: "thinking", thinking: "", signature: "" }, { type: "redacted_thinking", data: "x" },
    ]) expect(isOutput(block)).toBe(true);
    for (const block of [undefined, null, { text: "" }, { type: "text", text: "", citations: null }]) expect(isOutput(block)).toBe(false);
  });

  test("puts its note first in the usage history's description", () => {
    expect(withNote(note({}), "Chat completion using m")).toBe("Not charged: refused before any output (cyber). Chat completion using m");
    expect(withNote(null, "Chat completion using m")).toBe("Chat completion using m");
  });
});

test("the log tells a category that didn't come from Claude's null category", () => {
  const logged = (details: unknown, model = CLAUDE) => loggedCategory(bedrockRefusal("content_filtered", { stop_details: details })!, model);
  expect([logged(CYBER), logged({ ...CYBER, category: null }), logged(null), logged({ type: "refusal" })]).toEqual(["cyber", "none", "missing", "missing"]);
  // Only Claude is asked for one.
  expect([logged(null, NOVA), loggedCategory(googleRefusal("content_filter")!, { modelId: "google/gemini-4-neon", reasoningMode: "auto" })]).toEqual(["none", "none"]);
});

describe("withStopDetails", () => {
  const request = { modelId: "m", messages: [] };
  const paths = (modelId: string, reasoningMode: string | null = "auto") =>
    withStopDetails(request, { modelId, reasoningMode }).additionalModelResponseFieldPaths;
  const STOP_DETAILS = ["/stop_details", "/delta/stop_details"];

  test("asks the Claude models that refuse with a reason", () => {
    for (const modelId of [
      "global.anthropic.claude-opus-5-6", "eu.anthropic.claude-sonnet-5-5", "anthropic.claude-haiku-4-5-20251001-v1:0",
      "us.anthropic.claude-fable-5-2", "anthropic.claude-mythos-preview", "anthropic.claude-opus-4-20250514-v1:0",
      "arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-opus-5-5",
    ]) expect(paths(modelId)).toEqual(STOP_DETAILS);
  });

  test("leaves the requests of other models alone", () => {
    for (const modelId of [
      "anthropic.claude-3-7-sonnet-20250219-v1:0", "anthropic.claude-3-haiku-20240307-v1:0",
      "us.amazon.nova-2-lite-v1:0", "openai.gpt-oss-120b-1:0", "meta.llama3-3-70b-instruct-v1:0",
    ]) {
      expect(withStopDetails(request, { modelId, reasoningMode: "auto" })).toBe(request);
    }
    // A reasoning control chosen by mistake doesn't make another model Claude.
    expect(paths("openai.gpt-oss-120b-1:0", "anthropic_adaptive")).toBeUndefined();
  });

  test("goes by the configured reasoning control when the ID hides the model", () => {
    const profile = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6";
    expect(paths(profile, "anthropic_adaptive")).toEqual(STOP_DETAILS);
    expect(paths(profile, "anthropic_budget")).toEqual(STOP_DETAILS);
    for (const mode of ["auto", null, "nova", "openai"]) expect(paths(profile, mode)).toBeUndefined();
  });

  test("keeps the paths a request already has", () => {
    const asked = withStopDetails({ ...request, additionalModelResponseFieldPaths: ["/input_transformations"] }, { modelId: "anthropic.claude-opus-5-5", reasoningMode: "auto" });
    expect(asked.additionalModelResponseFieldPaths).toEqual(["/input_transformations", ...STOP_DETAILS]);
  });
});

describe("Google refusals", () => {
  test("take the reason after the colon as the category", () => {
    const reasons: Array<[string, string | null]> = [
      ["content_filter", null],
      ["content_filter:", null],
      ["content_filter: ", null],
      ["content_filter: OTHER", "other"],
      ["content_filter: PROHIBITED_CONTENT", "prohibited_content"],
      ["content_filter:SAFETY", "safety"],
      ["CONTENT_FILTER: Recitation", "recitation"],
      ["Content_Filter : spii ", "spii"],
    ];
    for (const [reason, category] of reasons) {
      expect(googleRefusal(reason)).toEqual({ text: PROVIDER_TEXT, details: { type: "refusal", category, explanation: null }, category: category ?? undefined });
    }
  });

  test("keep a refusal text that Google sends", () => {
    expect(googleRefusal("content_filter: OTHER", "I can't help with that.")).toEqual({
      text: "I can't help with that.", details: { type: "refusal", category: "other", explanation: "I can't help with that." }, category: "other",
    });
    for (const text of [undefined, null, "", {}]) expect(googleRefusal("content_filter", text)).toEqual({ ...UNEXPLAINED, category: undefined } as never);
  });

  test("don't come from other finish reasons, whatever text comes with them", () => {
    for (const reason of ["stop", "length", "tool_calls", "content_filters", "no content_filter: x", "MALFORMED_FUNCTION_CALL", "", null, undefined, 3]) {
      expect(googleRefusal(reason, "text")).toBeNull();
    }
  });
});

test("a refused message holds the text before the refusal and why it was refused", () => {
  const refusal = bedrockRefusal("content_filtered", { stop_details: CYBER })!;
  expect(refusedMessage("Partial", refusal)).toEqual({ role: "assistant", content: "Partial", refusal: EXPLANATION });
  expect(refusedMessage(null, refusal)).toEqual({ role: "assistant", content: null, refusal: EXPLANATION });
});

test("a stream finishes with one choice, after the refusal text if it was refused", () => {
  expect(finishChoices("tool_calls", null)).toEqual([{ index: 0, delta: {}, finish_reason: "tool_calls", logprobs: null }]);
  expect(finishChoices("content_filter", bedrockRefusal("content_filtered", { delta: { stop_details: CYBER } }))).toEqual([
    { index: 0, delta: { refusal: EXPLANATION }, finish_reason: null, logprobs: null },
    { index: 0, delta: {}, finish_reason: "content_filter", logprobs: null, stop_details: CYBER },
  ]);
});
