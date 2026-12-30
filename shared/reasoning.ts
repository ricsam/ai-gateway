/**
 * Reasoning-effort vocabulary and Bedrock model reasoning profiles.
 *
 * Shared by the backend (request mapping, model catalog responses) and the
 * admin UI (showing what "automatic" detection resolves to). Keep this module
 * free of runtime dependencies.
 */

/** Values accepted in the OpenAI-compatible `reasoning_effort` request field. */
export const REASONING_EFFORT_VALUES = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORT_VALUES)[number];

/** Upstream effort levels, ordered from least to most effort. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** How a model's reasoning controls are expressed in upstream requests (Bedrock Converse, or Vertex AI for gemini). */
export const REASONING_MODES = ["auto", "anthropic_adaptive", "anthropic_budget", "nova", "openai", "gemini"] as const;
export type ReasoningMode = (typeof REASONING_MODES)[number];
export type ReasoningStyle = Exclude<ReasoningMode, "auto">;

export const REASONING_MODE_LABELS: Record<ReasoningMode, string> = {
  auto: "Automatic (detect from model ID)",
  anthropic_adaptive: "Claude adaptive thinking + effort",
  anthropic_budget: "Claude extended thinking budget",
  nova: "Amazon Nova reasoning effort",
  openai: "OpenAI reasoning effort",
  gemini: "Gemini thinking level (Vertex AI)",
};

export interface ReasoningProfile {
  style: ReasoningStyle;
  /** Upstream effort levels the model accepts, in ascending order. */
  efforts: readonly EffortLevel[];
  /** Short human-readable description of the resolved profile. */
  label: string;
  /** True when the profile was recognized from the Bedrock model ID. */
  detected: boolean;
  /**
   * Anthropic adaptive only: thinking configuration that turns thinking off for
   * `reasoning_effort: "none"`. Absent when thinking is already off by default
   * or cannot be turned off, in which case the model default is used.
   */
  thinkingOff?: { type: "disabled" } | { type: "between_tools" };
  /** Adaptive models that allow fully disabling thinking even though it is off by default. */
  thinkingOptional?: boolean;
  /**
   * The model always thinks and the gateway has no way to turn thinking off (Gemini thinking levels): `none` is not
   * listed as an effort. A request for it sends no level, so the model runs at its own default.
   */
  thinkingAlwaysOn?: boolean;
  /** Anthropic adaptive only: request summarized thinking text (models whose default display is omitted). */
  summarizedDisplay?: boolean;
  /** Anthropic budget only: the model also accepts `output_config.effort` behind the effort-2025-11-24 beta. */
  effortBeta?: boolean;
  /**
   * Anthropic adaptive only: the model binds each thinking block to the conversation that
   * produced it ("preserved thinking") and accepts `thinking.block_binding` behind the
   * thinking-binding-controls-2026-08-01 beta.
   */
  preservedThinking?: boolean;
}

const ALL_LEVELS: readonly EffortLevel[] = EFFORT_LEVELS;
const WITHOUT_XHIGH: readonly EffortLevel[] = ["low", "medium", "high", "max"];
const BASIC_LEVELS: readonly EffortLevel[] = ["low", "medium", "high"];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORT_VALUES as readonly string[]).includes(value);
}

export function isReasoningMode(value: unknown): value is ReasoningMode {
  return typeof value === "string" && (REASONING_MODES as readonly string[]).includes(value);
}

/** A Claude model's family and version; previews have no version. */
export interface ClaudeModel { family: string; major: number | null; minor: number }

/** The Claude model that a Bedrock model, inference profile or ARN names, or null when the ID names none. */
export function parseClaudeModel(modelId: string): ClaudeModel | null {
  const id = modelId.trim().toLowerCase();
  // Current naming: claude-<family>-<major>[-<minor>], e.g. claude-opus-4-7,
  // claude-sonnet-4-5-20250929-v1:0 or claude-opus-4-20250514-v1:0 (no minor).
  const current = id.match(/(?:^|[./:])(?:anthropic\.)?claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/);
  if (current) return { family: current[1]!, major: Number(current[2]), minor: current[3] ? Number(current[3]) : 0 };
  const preview = id.match(/(?:^|[./:])(?:anthropic\.)?claude-(fable|mythos)-preview/);
  if (preview) return { family: `${preview[1]}-preview`, major: null, minor: 0 };
  // Legacy naming: claude-<major>-<minor>-<family>, e.g. claude-3-7-sonnet-20250219-v1:0.
  const legacy = id.match(/(?:^|[./:])(?:anthropic\.)?claude-(\d+)-(\d+)-(opus|sonnet|haiku)/);
  if (legacy) return { family: legacy[3]!, major: Number(legacy[1]), minor: Number(legacy[2]) };
  return null;
}

/** What tells whether a Bedrock model is Claude: its ID, or its configured reasoning control when the ID hides the model. */
export type ModelIdentity = { modelId: string; reasoningMode: string | null };

/**
 * Whether the model is Claude 4 or later. An ID that hides the model, such as an application inference profile's ARN,
 * counts when the model is configured with one of Claude's reasoning controls.
 */
export function isClaude4OrLater(model: ModelIdentity): boolean {
  const claude = parseClaudeModel(model.modelId);
  if (claude) return claude.major === null || claude.major >= 4;
  return detectReasoningProfile(model.modelId) === null && (model.reasoningMode?.startsWith("anthropic_") ?? false);
}

function adaptive(label: string, efforts: readonly EffortLevel[], options: Pick<ReasoningProfile, "thinkingOff" | "summarizedDisplay" | "thinkingOptional" | "preservedThinking"> = {}): ReasoningProfile {
  return { style: "anthropic_adaptive", efforts, label, detected: true, ...options };
}

/**
 * Models with preserved thinking: Claude Opus, Sonnet and Haiku 5.5, Fable and Mythos 5.1,
 * and later versions. Earlier models (such as Claude Opus 5) reject `thinking.block_binding`.
 */
function hasPreservedThinking({ family, major, minor }: ClaudeModel): boolean {
  if (major === null || major < 5) return false;
  if (major > 5) return true;
  return family === "fable" || family === "mythos" ? minor >= 1 : minor >= 5;
}

function budget(label: string, effortBeta = false): ReasoningProfile {
  return { style: "anthropic_budget", efforts: BASIC_LEVELS, label, detected: true, ...(effortBeta && { effortBeta }) };
}

function claudeProfile(model: ClaudeModel): ReasoningProfile {
  const name = model.major === null
    ? `Claude ${model.family.replace("-preview", " Preview").replace(/^./, (c) => c.toUpperCase())}`
    : `Claude ${model.family.replace(/^./, (c) => c.toUpperCase())} ${model.major}${model.minor ? `.${model.minor}` : ""}`;
  const { family, major, minor } = model;
  const preserved = hasPreservedThinking(model) ? { preservedThinking: true } : {};
  // Fable and Mythos only support adaptive thinking, which is always on.
  if (family === "fable-preview" || family === "mythos-preview") return adaptive(name, WITHOUT_XHIGH, { summarizedDisplay: true });
  if (family === "fable" || family === "mythos" || major === null) return adaptive(name, ALL_LEVELS, { summarizedDisplay: true, ...preserved });
  if (major >= 5) {
    // Opus 5.5+ always thinks; Sonnet 5.5+ turns up-front thinking off with between_tools;
    // Opus/Sonnet 5 accept thinking.type "disabled". Unknown variants keep the model default for "none".
    if (family === "opus" && minor >= 5) return adaptive(name, ALL_LEVELS, { summarizedDisplay: true, ...preserved });
    if (family === "sonnet" && minor >= 5) return adaptive(name, ALL_LEVELS, { summarizedDisplay: true, thinkingOff: { type: "between_tools" }, ...preserved });
    if ((family === "opus" || family === "sonnet") && minor === 0) return adaptive(name, ALL_LEVELS, { summarizedDisplay: true, thinkingOff: { type: "disabled" }, ...preserved });
    return adaptive(name, ALL_LEVELS, { summarizedDisplay: true, ...preserved });
  }
  if (major === 4) {
    // 4.7+ reject budget thinking, default to omitted thinking display, and add xhigh.
    if (minor >= 7) return adaptive(name, ALL_LEVELS, { summarizedDisplay: true });
    // 4.6 deprecates budget thinking; its default display is already summarized.
    if (minor === 6) return adaptive(name, WITHOUT_XHIGH, { thinkingOptional: true });
    if (minor === 5 && family === "opus") return budget(name, true);
    return budget(name);
  }
  return budget(name);
}

/** Recognize the reasoning profile of a Bedrock model, inference profile, or ARN from its identifier. */
export function detectReasoningProfile(modelId: string): ReasoningProfile | null {
  const id = modelId.trim().toLowerCase();
  const claude = parseClaudeModel(id);
  if (claude) return claudeProfile(claude);
  if (/(?:^|[./:])amazon\.nova-2-/.test(id)) return { style: "nova", efforts: BASIC_LEVELS, label: "Amazon Nova 2", detected: true };
  if (/(?:^|[./:])openai\.gpt-oss-/.test(id)) return { style: "openai", efforts: BASIC_LEVELS, label: "OpenAI gpt-oss", detected: true };
  const gemini = id.match(/^(?:google\/)?(gemini-[a-z0-9.-]+)/);
  if (gemini) return geminiProfile(gemini[1]!);
  return null;
}

const GEMINI_XHIGH: readonly EffortLevel[] = ["low", "medium", "high", "xhigh"];

/** Gemini on Vertex AI: thinking levels. Gemini 4 Neon adds xhigh; others take low, medium and high. */
function geminiProfile(id: string): ReasoningProfile {
  const label = id.replace(/^gemini-/, "Gemini ").replace(/-/g, " ").replace(/\b([a-z])/g, (c) => c.toUpperCase());
  return { style: "gemini", efforts: /^gemini-4-neon(?:$|-)/.test(id) ? GEMINI_XHIGH : BASIC_LEVELS, label, detected: true, thinkingAlwaysOn: true };
}

function genericProfile(style: ReasoningStyle): ReasoningProfile {
  switch (style) {
    case "anthropic_adaptive": return { style, efforts: ALL_LEVELS, label: "Claude adaptive thinking", detected: false, summarizedDisplay: true };
    case "anthropic_budget": return { style, efforts: BASIC_LEVELS, label: "Claude extended thinking budget", detected: false };
    case "nova": return { style, efforts: BASIC_LEVELS, label: "Amazon Nova reasoning", detected: false };
    case "openai": return { style, efforts: BASIC_LEVELS, label: "OpenAI reasoning", detected: false };
    case "gemini": return { style, efforts: BASIC_LEVELS, label: "Gemini thinking level", detected: false, thinkingAlwaysOn: true };
  }
}

/**
 * Resolve the effective reasoning profile for a configured model. Automatic mode
 * uses model-ID detection and falls back to the historical Claude thinking-budget
 * mapping for identifiers it cannot recognize (for example application inference
 * profile ARNs). An explicit mode reuses detected details when they agree.
 */
export function resolveReasoningProfile(modelId: string, mode: string | null | undefined): ReasoningProfile {
  const detected = detectReasoningProfile(modelId);
  if (!isReasoningMode(mode) || mode === "auto") return detected ?? genericProfile("anthropic_budget");
  return detected?.style === mode ? detected : genericProfile(mode);
}

/** Map a requested effort onto a level the profile supports: minimal behaves like low, then clamp down, then up. */
export function resolveEffortLevel(requested: Exclude<ReasoningEffort, "none">, supported: readonly EffortLevel[]): EffortLevel {
  const wanted: EffortLevel = requested === "minimal" ? "low" : requested;
  if (supported.includes(wanted)) return wanted;
  const rank = EFFORT_LEVELS.indexOf(wanted);
  const below = [...supported].filter((level) => EFFORT_LEVELS.indexOf(level) < rank).pop();
  if (below) return below;
  return supported.find((level) => EFFORT_LEVELS.indexOf(level) > rank) ?? wanted;
}

/**
 * Reasoning-effort values a client can usefully send for a model (empty when reasoning is disabled). `none` is
 * left out for models that always think, where it would not turn thinking off.
 */
export function supportedReasoningEfforts(model: { modelId: string; thinking: boolean; reasoningMode?: string | null }): ReasoningEffort[] {
  if (!model.thinking) return [];
  const profile = resolveReasoningProfile(model.modelId, model.reasoningMode);
  return profile.thinkingAlwaysOn ? [...profile.efforts] : ["none", ...profile.efforts];
}
