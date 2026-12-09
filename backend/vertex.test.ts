import { describe, expect, test } from "bun:test";
import { isVertexLocation, isVertexProjectId, parseVertexError, vertexChatCompletionsUrl, vertexHost, vertexModelName } from "./vertex";
import { detectReasoningProfile, requestedEffortLevel, resolveReasoningProfile, supportedReasoningEfforts } from "../shared/reasoning";

describe("Vertex AI endpoints", () => {
  test("hosts follow the location", () => {
    expect(vertexHost("global")).toBe("aiplatform.googleapis.com");
    expect(vertexHost("eu")).toBe("aiplatform.eu.rep.googleapis.com");
    expect(vertexHost("us")).toBe("aiplatform.us.rep.googleapis.com");
    expect(vertexHost("europe-west4")).toBe("europe-west4-aiplatform.googleapis.com");
  });

  test("the chat completions URL names project and location", () => {
    expect(vertexChatCompletionsUrl("genial-beaker-487208-i5", "eu"))
      .toBe("https://aiplatform.eu.rep.googleapis.com/v1/projects/genial-beaker-487208-i5/locations/eu/endpoints/openapi/chat/completions");
  });

  test("model names get the google publisher unless they name one", () => {
    expect(vertexModelName("gemini-4-neon")).toBe("google/gemini-4-neon");
    expect(vertexModelName("meta/llama-4-maverick")).toBe("meta/llama-4-maverick");
  });

  test("project IDs and locations are validated", () => {
    expect(isVertexProjectId("genial-beaker-487208-i5")).toBe(true);
    expect(isVertexProjectId("75652111965")).toBe(true);
    expect(isVertexProjectId("Bad_Project")).toBe(false);
    for (const location of ["global", "eu", "us", "europe-west4", "us-central1"]) expect(isVertexLocation(location)).toBe(true);
    for (const location of ["", "eu.evil.com", "europe-west4/x", "EU"]) expect(isVertexLocation(location)).toBe(false);
  });
});

describe("parseVertexError", () => {
  test("reads Vertex's array error body", () => {
    const error = parseVertexError(400, JSON.stringify([{ error: { code: 400, message: "Function call is missing a thought_signature", status: "INVALID_ARGUMENT" } }]));
    expect(error).toMatchObject({ status: 400, googleStatus: "INVALID_ARGUMENT", message: "Function call is missing a thought_signature" });
  });

  test("falls back to the status for other bodies", () => {
    expect(parseVertexError(502, "<html>Bad gateway</html>").message).toBe("Vertex AI returned HTTP 502");
  });
});

describe("Gemini reasoning profiles", () => {
  test("Gemini 4 Neon takes xhigh; other Gemini models low to high", () => {
    expect(detectReasoningProfile("gemini-4-neon")).toMatchObject({ style: "gemini", efforts: ["low", "medium", "high", "xhigh"], detected: true });
    expect(detectReasoningProfile("google/gemini-3.5-flash")).toMatchObject({ style: "gemini", efforts: ["low", "medium", "high"] });
    expect(supportedReasoningEfforts({ modelId: "gemini-4-neon", thinking: true })).toEqual(["low", "medium", "high", "xhigh"]);
  });

  test("Gemini always thinks: none is not listed, and a request for it runs at the lowest level", () => {
    expect(supportedReasoningEfforts({ modelId: "google/gemini-4-neon", thinking: true })).toEqual(["low", "medium", "high", "xhigh"]);
    expect(supportedReasoningEfforts({ modelId: "google/gemini-3.5-flash", thinking: true })).toEqual(["low", "medium", "high"]);
    expect(supportedReasoningEfforts({ modelId: "publishers/custom-model", thinking: true, reasoningMode: "gemini" })).toEqual(["low", "medium", "high"]);
    const neon = resolveReasoningProfile("google/gemini-4-neon", "auto");
    expect(requestedEffortLevel("none", neon)).toBe("low");
    expect(requestedEffortLevel("minimal", neon)).toBe("low");
    expect(requestedEffortLevel("max", neon)).toBe("xhigh");
    // Models that can turn thinking off still list none and send no level for it.
    expect(supportedReasoningEfforts({ modelId: "anthropic.claude-opus-5-5", thinking: true })[0]).toBe("none");
    expect(requestedEffortLevel("none", resolveReasoningProfile("anthropic.claude-opus-5-5", "auto"))).toBeUndefined();
  });
});
