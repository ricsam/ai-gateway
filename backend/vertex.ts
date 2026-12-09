/**
 * Google Vertex AI: the configured project, location and API key, and the
 * URLs of its OpenAI-compatible Chat Completions endpoint.
 *
 * Vertex serves Gemini (and some Model Garden models) through
 * `.../endpoints/openapi/chat/completions`, which takes OpenAI's request and
 * response format. The gateway authenticates with an API key bound to a
 * service account (Google calls it an authorization key), sent in
 * `x-goog-api-key`.
 */
import { eq } from "drizzle-orm";
import db from "./db";
import { vertexConfigurationTable } from "./schema";
import { decryptSetting } from "./settings-crypto";

/** Encryption context of the stored API key. */
export const VERTEX_API_KEY_CONTEXT = "vertex:api-key";

export class VertexNotConfiguredError extends Error {
  override name = "VertexNotConfiguredError";
  code = "provider_not_configured";
  constructor() { super("Google Vertex AI project, location and API key are not configured"); }
}

/** Project IDs: 6 to 30 lowercase letters, digits and hyphens. Project numbers are accepted too. */
const PROJECT_ID = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|\d{1,20})$/;
/** global, a multi-region (eu, us) or a region such as europe-west4. */
const LOCATION = /^(?:global|[a-z]{2,}|[a-z]+-[a-z]+\d+)$/;

export function isVertexProjectId(value: string): boolean {
  return PROJECT_ID.test(value);
}

export function isVertexLocation(value: string): boolean {
  return LOCATION.test(value);
}

/**
 * The API host of a location: `global` uses aiplatform.googleapis.com, the
 * multi-regions (`eu`, `us`) their data-residency hosts, and a region its
 * regional host.
 */
export function vertexHost(location: string): string {
  if (location === "global") return "aiplatform.googleapis.com";
  if (!location.includes("-")) return `aiplatform.${location}.rep.googleapis.com`;
  return `${location}-aiplatform.googleapis.com`;
}

export function vertexChatCompletionsUrl(projectId: string, location: string): string {
  return `https://${vertexHost(location)}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/endpoints/openapi/chat/completions`;
}

/** The model name Vertex's OpenAI-compatible endpoint takes: `google/` unless the ID names its publisher. */
export function vertexModelName(modelId: string): string {
  return modelId.includes("/") ? modelId : `google/${modelId}`;
}

export interface VertexTarget {
  url: string;
  apiKey: string;
  projectId: string;
  location: string;
}

let cachedKey: { revision: number; apiKey: string } | null = null;

export function invalidateVertexCredentials(): void {
  cachedKey = null;
}

/** Where to send a request for a model, with the location override of the model or of a test. */
export async function getVertexTarget(locationOverride?: string | null): Promise<VertexTarget> {
  const [configuration] = await db.select().from(vertexConfigurationTable).where(eq(vertexConfigurationTable.id, "main")).limit(1);
  const location = locationOverride?.trim() || configuration?.defaultLocation;
  if (!configuration?.projectId || !configuration.apiKeyEnvelope || !location) throw new VertexNotConfiguredError();
  if (cachedKey?.revision !== configuration.revision) {
    cachedKey = { revision: configuration.revision, apiKey: await decryptSetting(configuration.apiKeyEnvelope, VERTEX_API_KEY_CONTEXT) };
  }
  return { url: vertexChatCompletionsUrl(configuration.projectId, location), apiKey: cachedKey.apiKey, projectId: configuration.projectId, location };
}

/** An error response from Vertex AI: its HTTP status, Google status (INVALID_ARGUMENT, …) and message. */
export class VertexApiError extends Error {
  override name = "VertexApiError";
  constructor(readonly status: number, readonly googleStatus: string | null, message: string) { super(message); }
}

/** The error of a Vertex error body, which is `{ error }` or an array of them. */
export function parseVertexError(status: number, body: string): VertexApiError {
  let value: unknown;
  try { value = JSON.parse(body); } catch { value = undefined; }
  const first = Array.isArray(value) ? value[0] : value;
  const error = first && typeof first === "object" ? (first as { error?: unknown }).error : undefined;
  if (error && typeof error === "object") {
    const { message, status: googleStatus } = error as { message?: unknown; status?: unknown };
    return new VertexApiError(status, typeof googleStatus === "string" ? googleStatus : null, typeof message === "string" && message ? message : `Vertex AI returned HTTP ${status}`);
  }
  return new VertexApiError(status, null, `Vertex AI returned HTTP ${status}`);
}

/** Vertex AI could not be reached, or the connection broke before it answered. */
export class VertexUnavailableError extends Error {
  override name = "VertexUnavailableError";
  constructor(cause: unknown) { super("Vertex AI could not be reached", { cause }); }
}

/** Send a Chat Completions request to Vertex AI. Resolves with the response when it is a success. */
export async function sendVertexChatCompletion(target: VertexTarget, body: unknown, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(target.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": target.apiKey },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new VertexUnavailableError(error);
  }
  if (!response.ok) throw parseVertexError(response.status, await response.text().catch(() => ""));
  return response;
}

/** Send a short prompt to a Vertex model, for connection and model tests. Throws on failure. */
export async function testVertexModel(modelId: string, prompt: string, location?: string | null) {
  const target = await getVertexTarget(location);
  const response = await sendVertexChatCompletion(target, {
    model: vertexModelName(modelId.trim()),
    messages: [{ role: "user", content: prompt }],
    max_tokens: 1024,
  }, AbortSignal.timeout(60_000));
  const body = await response.json() as {
    choices?: Array<{ message?: { content?: string | null } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
  };
  return {
    text: body.choices?.[0]?.message?.content ?? "",
    inputTokens: body.usage?.prompt_tokens ?? 0,
    outputTokens: (body.usage?.completion_tokens ?? 0) + (body.usage?.completion_tokens_details?.reasoning_tokens ?? 0),
    location: target.location,
  };
}
