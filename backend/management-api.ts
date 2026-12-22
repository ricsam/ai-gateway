import { ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { and, asc, count, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import db from "./db";
import { generateUserApiKey, hashApiKey, userApiKeyScopes } from "./api-key-utils";
import { getBedrockClient, invalidateBedrockClients, ProviderNotConfiguredError } from "./bedrock";
import { invalidateAuthProviderRuntime } from "./auth-provider-runtime";
import { validateBrandingImage } from "./branding-assets";
import { ManagementAuthError, MANAGEMENT_SCOPES, requireManagementPrincipal, requireScope, type ManagementPrincipal, type ManagementScope } from "./management-auth";
import { fetchOidcDiscoveryMetadata, oidcDiscoveryUrl, requiresAuthorizationResponseIssuer } from "./oidc-metadata";
import {
  apiKeysTable, applicationSettingsTable, auditEventsTable, authProvidersTable, awsConfigurationTable, brandingAssetsTable,
  creditEventsTable, groupMembersTable, groupsTable, managementApiKeysTable, reasoningReplayEntriesTable, userTable, vertexConfigurationTable,
} from "./schema";
import {
  invalidateVertexCredentials, isVertexLocation, isVertexProjectId, testVertexModel, VERTEX_API_KEY_CONTEXT, VertexApiError, VertexNotConfiguredError,
} from "./vertex";
import { applySecretWrite, maskAccessKey, secretStatus, type SecretWrite } from "./settings-crypto";
import resetCredits from "./jobs/reset-credits";
import {
  analyticsScope, getBalanceBurndown, getCreditsConsumed, getGroupSummary, getGroupUserBurndowns,
  getModelSummary, getTokensConsumed, getUsageByModel, getUserSummary,
  parseAnalyticsWindow, validateBucketSize,
} from "./analytics-service";
import { AnalyticsQueryError } from "../shared/analytics-time-ranges";
import { getThroughput } from "./throughput-service";
import {
  CatalogError, createAlias, createApp, createModel, deleteCatalogEntry, deleteModel, loadCatalogView, patchAlias, patchApp, updateModel,
} from "./model-alias-service";
import { aliasCreateSchema, aliasPatchSchema, appCreateSchema, appPatchSchema } from "../shared/alias-contract";
import { modelCreateSchema, modelUpdateSchema } from "../shared/model-contract";
import { bulkUpdateUsersByGroups, createLocalUser, deleteUser, setUserGroups, setUserPassword, updateUser } from "./user-service";
import { METERED_USAGE_EVENT_TYPES } from "./usage-contract";
import { monthlySpendRemainingQuery, numberOrNull } from "./monthly-spend";
import type { MonthlyCreditMode } from "../shared/credit-control";

const jsonHeaders = { "content-type": "application/json" };

function response(requestId: string, body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "x-request-id": requestId } });
}
function failure(requestId: string, status: number, code: string, message: string, details?: unknown): Response {
  return response(requestId, { error: { code, message, requestId, ...(details ? { details } : {}) } }, status);
}
async function body<T>(request: Request): Promise<T> { return request.json() as Promise<T>; }
function pagination(url: URL) {
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 50), 1), 100);
  const offset = Math.max(Number(url.searchParams.get("offset") || 0), 0);
  return { limit, offset };
}
/** Case-insensitive substring pattern that treats LIKE wildcards in the input literally. */
function containsPattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}
/** An analytics request's window, interval and people: repeated userId and groupId select their union. */
function analyticsInput(url: URL) {
  const query = url.searchParams;
  const window = parseAnalyticsWindow({ timeRange: query.get("timeRange"), start: query.get("start"), end: query.get("end") });
  const bucketSize = validateBucketSize(window, query.get("bucketSize"));
  const scope = analyticsScope(query.getAll("userId"), query.getAll("groupId"));
  return { window, bucketSize, scope };
}
function userDto(user: typeof userTable.$inferSelect, groups: { id: string; name: string; role: string }[] = [], monthlySpendRemaining: number | null = null) {
  return { id: user.id, username: user.username, name: user.name, email: user.email, role: user.role, enabled: user.enabled,
    mustChangePassword: user.mustChangePassword, creditBalance: user.creditBalance,
    defaultMonthlyCredits: user.defaultMonthlyCredits, monthlyCreditMode: user.monthlyCreditMode, rolloverCap: user.rolloverCap,
    monthlySpendLimit: user.monthlySpendLimit, monthlySpendRemaining: user.monthlySpendLimit === null ? null : monthlySpendRemaining,
    monthlyCreditsAppliedAt: user.monthlyCreditsAppliedAt?.toISOString() ?? null, createdAt: user.createdAt.toISOString(), groups };
}
/** What a user's monthly spend limit has left this UTC month; null without a limit. */
async function monthlySpendRemainingOf(userId: string): Promise<number | null> {
  const [row] = await db.select({ value: monthlySpendRemainingQuery() }).from(userTable).where(eq(userTable.id, userId)).limit(1);
  return numberOrNull(row?.value);
}
async function audit(principal: ManagementPrincipal, requestId: string, action: string, targetType: string, targetId: string | null, metadata: Record<string, unknown> = {}) {
  await db.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action, targetType, targetId, requestId, metadata });
}
function secretWrite(value: unknown): SecretWrite | undefined {
  if (!value) return undefined;
  if (typeof value !== "object" || !("operation" in value)) throw new Error("Secret write must specify preserve, replace, or clear");
  const write = value as SecretWrite;
  if (write.operation === "replace" && (!write.value || write.value.length > 4096)) throw new Error("Replacement secret is required and too long");
  if (!["preserve", "replace", "clear"].includes(write.operation)) throw new Error("Invalid secret operation");
  return write;
}

const managementSecurity = [{ cookieSession: [] }, { managementKey: [] }];
/** The Vertex AI configuration as the API shows it: the API key only as configured or not. */
function vertexDto(vertex: typeof vertexConfigurationTable.$inferSelect) {
  return { revision: vertex.revision, projectId: vertex.projectId, defaultLocation: vertex.defaultLocation, apiKey: secretStatus(vertex.apiKeyEnvelope),
    lastTestedAt: vertex.lastTestedAt, lastTestSucceeded: vertex.lastTestSucceeded, lastTestMessage: vertex.lastTestMessage };
}
/** The credit fields of users, as their create and update operations take them. */
const USER_CREDIT_FIELDS = "Credits are USD. `creditBalance` is the balance; changing it records an administrator adjustment. `defaultMonthlyCredits` are the monthly credits, and `monthlyCreditMode` says what the monthly run does with them: `reset` (the default) replaces the balance with them, so unspent credits expire; `rollover` adds them to the balance, so unspent credits carry over, up to `rolloverCap` when it is set (null: no cap). `monthlySpendLimit` caps the metered usage charged in a UTC calendar month whatever the balance (null: no limit). Users also include `monthlySpendRemaining`, what the limit leaves this month (null without a limit), and `monthlyCreditsAppliedAt`, when the monthly run last applied their monthly credits.";
/** An OpenAPI request body from the zod schema that validates it. */
function jsonBody(schema: z.ZodType) {
  const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return { required: true, content: { "application/json": { schema: jsonSchema } } };
}
const parameter = (name: string) => ({ $ref: `#/components/parameters/${name}` });
// A rolling timeRange, or a custom window from start and end.
const ANALYTICS_WINDOW = [parameter("TimeRange"), parameter("Start"), parameter("End")];
const BUCKET = parameter("BucketSize");
const ANALYTICS_SELECTION = [parameter("UserId"), parameter("GroupId")];
const OPENAPI = {
  openapi: "3.1.0", info: { title: "AI Gateway Management API", version: "1.0.0" },
  servers: [{ url: "/management/v1" }], security: managementSecurity,
  components: {
    securitySchemes: { managementKey: { type: "http", scheme: "bearer", bearerFormat: "aigm_" }, cookieSession: { type: "apiKey", in: "cookie", name: "better-auth.session_token" } },
    schemas: {
      Error: { type: "object", required: ["error"], properties: { error: { type: "object", required: ["code", "message", "requestId"], properties: { code: { type: "string" }, message: { type: "string" }, requestId: { type: "string" } } } } },
      TimePoint: { type: "object", required: ["time"], properties: { time: { type: "string", format: "date-time" } } },
      TokenSummary: { type: "object", required: ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWrite5mTokens", "cacheWrite1hTokens", "total"], properties: { inputTokens: { type: "integer" }, outputTokens: { type: "integer" }, cacheReadTokens: { type: "integer" }, cacheWrite5mTokens: { type: "integer" }, cacheWrite1hTokens: { type: "integer" }, total: { type: "integer" } } },
      ThroughputStats: {
        type: "object",
        description: "Metered inference in the window. Tokens are input + cache writes + output, as Bedrock counts them toward tokens-per-minute quotas: cache reads are excluded and model-specific output burndown multipliers are not applied.",
        required: ["requests", "tokens", "activeHours", "steadyStateTpm", "steadyStateRpm", "peakTpm", "peakTpmAt", "peakRpm", "peakRpmAt", "avgInputTokensPerRequest", "avgOutputTokensPerRequest", "avgCacheReadTokensPerRequest"],
        properties: {
          requests: { type: "integer", description: "Metered inference requests" },
          tokens: { type: "integer", description: "Input, cache-write and output tokens" },
          activeHours: { type: "number", description: "Hours of the window's one-hour periods, counted from its start, with at least one request. A custom window that does not span whole hours ends with a shorter period, which counts only its length." },
          steadyStateTpm: { type: "number", description: "tokens / (60 × activeHours): average tokens per minute across the hours with traffic" },
          steadyStateRpm: { type: "number", description: "requests / (60 × activeHours): average requests per minute across the hours with traffic" },
          peakTpm: { type: "integer", description: "Tokens in the busiest UTC calendar minute" },
          peakTpmAt: { type: ["string", "null"], format: "date-time", description: "Start of that minute" },
          peakRpm: { type: "integer", description: "Requests in the busiest UTC calendar minute" },
          peakRpmAt: { type: ["string", "null"], format: "date-time", description: "Start of that minute" },
          avgInputTokensPerRequest: { type: "number", description: "(Input + cache-write tokens) / requests" },
          avgOutputTokensPerRequest: { type: "number", description: "Output tokens / requests" },
          avgCacheReadTokensPerRequest: { type: "number", description: "Cache-read tokens / requests; not part of the TPM values or average input" },
        },
      },
    },
    parameters: {
      TimeRange: { name: "timeRange", in: "query", description: "Rolling window ending now: hour = 60 minutes, day = 24 hours, week = 7 days, month = 30 days, quarter = 90 days, year = 365 days. Days are exactly 24 hours, not calendar periods. For a custom window, send start and end instead (or with timeRange=custom).", schema: { type: "string", enum: ["hour", "day", "week", "month", "quarter", "year", "custom"], default: "month" } },
      Start: { name: "start", in: "query", description: "Start of a custom window, included: an ISO 8601 date (00:00 UTC), such as 2026-10-01, or a date and time with Z or a UTC offset, such as 2026-10-01T09:30:00Z. Requires end; the window spans 1 minute to 10 years.", schema: { type: "string" } },
      End: { name: "end", in: "query", description: "End of a custom window, excluded, in the same format as start: end=2026-11-01 ends the window at the end of 31 October UTC.", schema: { type: "string" } },
      BucketSize: { name: "bucketSize", in: "query", description: "Chart interval. Each rolling range allows a fixed set; a custom window allows every interval no longer than the window that gives at most 400 buckets. The default suits the window.", schema: { type: "string", enum: ["15s", "1m", "5m", "30m", "1h", "1d", "1w", "1mo"] } },
      UserId: { name: "userId", in: "query", style: "form", explode: true, schema: { type: "array", items: { type: "string" } }, description: "Only these users. Repeat to select several; with groupId, analytics cover the selected users and groups together, each user once. At most 100 IDs in all." },
      GroupId: { name: "groupId", in: "query", style: "form", explode: true, schema: { type: "array", items: { type: "string" } }, description: "Only the current members of these groups. Repeat to select several; combines with userId like it." },
    },
  },
  paths: {
    "/users": { get: { summary: "List users", parameters: [
      { name: "search", in: "query", schema: { type: "string" }, description: "Case-insensitive substring of the username, email or display name" },
      { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
      { name: "offset", in: "query", schema: { type: "integer", minimum: 0, default: 0 } },
    ] }, post: { summary: "Create local user", description: `Takes \`username\`, \`email\`, \`name\` and \`password\`, and optionally \`role\`, \`enabled\`, \`mustChangePassword\`, \`groupIds\` and the credit fields. ${USER_CREDIT_FIELDS}` } },
    "/users/{id}": { get: { summary: "Get user" }, patch: { summary: "Update user", description: `Send only the fields to change. ${USER_CREDIT_FIELDS}` }, delete: { summary: "Delete user" } },
    "/users/{id}/password": { post: { summary: "Set a local password and revoke sessions" } },
    "/users/{id}/groups": { put: { summary: "Replace a user's manual group memberships" } },
    "/users/{id}/api-keys": { get: { summary: "List a user's inference keys" }, post: { summary: "Create a one-time inference key for a user" } },
    "/users/{id}/api-keys/{keyId}": { delete: { summary: "Revoke a user's inference key" } },
    "/users/monthly-reset": { post: { summary: "Apply monthly credits now", description: "Applies every user's monthly credits as the scheduler does on the first day of each UTC month: resets `reset` users to them and adds them to `rollover` users' balances, up to each rollover cap. A rollover user receives one month's credits once per UTC month, so a rollover user who already received this month's is skipped. Returns `usersReset`, `usersRolledOver` and `usersSkipped`." } },
    "/groups": { get: { summary: "List groups" }, post: { summary: "Create group" } },
    "/groups/{id}": { get: { summary: "Get a group and its members" }, patch: { summary: "Update a group" }, delete: { summary: "Delete a group" } },
    "/groups/{id}/members": { post: { summary: "Add a group member" } },
    "/groups/{id}/members/{userId}": { patch: { summary: "Update a membership role" }, delete: { summary: "Remove a manual membership" } },
    "/groups/bulk-user-update": { post: { summary: "Update all distinct users in selected groups", description: "Takes `groupIds` and any of `enabled`, `defaultMonthlyCredits`, `monthlyCreditMode`, `rolloverCap` and `monthlySpendLimit` (as for a user), and applies them once to each distinct member." } },
    "/auth/providers": { get: { summary: "List login providers" }, post: { summary: "Create login provider" } },
    "/auth/providers/{id}": { patch: { summary: "Update a login provider" }, delete: { summary: "Delete a login provider" } },
    "/auth/providers/{id}/test": { post: { summary: "Test provider configuration" } },
    "/branding": { get: { summary: "Get branding" }, put: { summary: "Update branding" } },
    "/branding/assets/{kind}": { post: { summary: "Upload a logo or favicon" }, delete: { summary: "Delete an uploaded asset" } },
    "/settings": { get: { summary: "Get runtime inference settings" }, put: { summary: "Update runtime inference settings (shares the branding revision)" } },
    "/aws": { get: { summary: "Get redacted AWS configuration" }, put: { summary: "Update AWS configuration" } },
    "/aws/test": { post: { summary: "Test configured AWS credentials against a Bedrock model" } },
    "/vertex": {
      get: { summary: "Get redacted Google Vertex AI configuration", description: "Returns `revision`, `projectId`, `defaultLocation`, `apiKey: { configured }` and the last connection test. The API key is never returned." },
      put: { summary: "Update Google Vertex AI configuration", description: "Takes `revision`, and any of `projectId`, `defaultLocation` (global, a multi-region such as eu or us, or a region such as europe-west4) and `apiKey` (a secret write: preserve, replace or clear). The API key is an API key bound to a service account and restricted to aiplatform.googleapis.com." },
    },
    "/vertex/test": { post: { summary: "Test the Vertex AI configuration against a model", description: "Takes `modelId` (such as gemini-4-neon) and optionally `location`." } },
    "/models": {
      get: { summary: "List configured models", description: "Ordered by name. `available` is true when API clients can use the model: it is enabled and /v1/models lists it." },
      post: { summary: "Create a model", description: "`modelId` is the Bedrock model ID, inference profile or ARN, and also the model's public ID. Prices are USD per million tokens.", requestBody: jsonBody(modelCreateSchema.strict()) },
    },
    "/models/{id}": {
      get: { summary: "Get a model" },
      patch: { summary: "Change a model's fields", description: "Send only the fields to change; null clears an optional field (cache prices, context window, description, region, default effort).", requestBody: jsonBody(modelUpdateSchema.strict()) },
      delete: { summary: "Delete a model that no alias references" },
    },
    "/model-aliases": {
      get: { summary: "List model aliases", description: "`available` is true when /v1/models lists the alias: it and its upstream model are enabled and its reasoning settings suit the upstream model." },
      post: { summary: "Create a model alias", description: "`modelId` is the alias's public ID; `upstreamModelId` is the ID of a configured model. With `reasoningSource: \"alias\"` (pinned) the alias sets `thinking` and `effort`; with `\"client\"` requests choose `reasoning_effort`.", requestBody: jsonBody(aliasCreateSchema.strict()) },
    },
    "/model-aliases/{id}": {
      get: { summary: "Get a model alias" },
      patch: { summary: "Change a model alias's fields", requestBody: jsonBody(aliasPatchSchema.strict()) },
      delete: { summary: "Delete a model alias that no app tier maps to" },
    },
    "/model-apps": {
      get: { summary: "List apps", description: "Each tier's public ID is `<app>-<tier>`; `available` is true when /v1/models lists it." },
      post: { summary: "Create an app", description: "Tiers default to min, low, medium, high and max, unmapped. Map a tier by setting its `aliasId` to an alias ID.", requestBody: jsonBody(appCreateSchema.strict()) },
    },
    "/model-apps/{id}": {
      get: { summary: "Get an app" },
      patch: { summary: "Change an app's fields", description: "`tiers` replaces the whole tier list.", requestBody: jsonBody(appPatchSchema.strict()) },
      delete: { summary: "Delete an app" },
    },
    "/management-keys": { get: { summary: "List management keys" }, post: { summary: "Create management key" } },
    "/management-keys/{id}": { delete: { summary: "Revoke a management key" } },
    "/audit-events": { get: { summary: "List audit events" } },
    "/usage/summary": { get: { summary: "Summarize usage over a period" } },
    "/usage/events": { get: { summary: "List metered usage ledger events" } },
    "/analytics/burndown": { get: { summary: "Gap-filled balance burndown", parameters: [...ANALYTICS_WINDOW, BUCKET, ...ANALYTICS_SELECTION], responses: { "200": { description: "Balance after each bucket (the last one: at the window's end) and the current balance" } } } },
    "/analytics/consumed": { get: { summary: "Gap-filled credits consumed", parameters: [...ANALYTICS_WINDOW, BUCKET, ...ANALYTICS_SELECTION], responses: { "200": { description: "Consumed credit points" } } } },
    "/analytics/by-model": { get: { summary: "Top-N model time series with Other", parameters: [...ANALYTICS_WINDOW, BUCKET, ...ANALYTICS_SELECTION, { name: "topN", in: "query", schema: { type: "integer", minimum: 1, maximum: 20, default: 5 } }], responses: { "200": { description: "Model time series" } } } },
    "/analytics/model-summary": { get: { summary: "Model token and credit summary", parameters: [...ANALYTICS_WINDOW, BUCKET, ...ANALYTICS_SELECTION], responses: { "200": { description: "Per-model summary" } } } },
    "/analytics/tokens": { get: { summary: "Stacked token time series and totals", parameters: [...ANALYTICS_WINDOW, BUCKET, ...ANALYTICS_SELECTION], responses: { "200": { description: "Token points and summary" } } } },
    "/analytics/throughput": { get: {
      summary: "Steady-state and peak tokens and requests per minute, and average tokens per request, overall and per model",
      parameters: [...ANALYTICS_WINDOW, ...ANALYTICS_SELECTION],
      responses: { "200": { description: "Throughput of all models together (`summary`; its peaks are the busiest minutes across models) and per upstream model, ordered by tokens", content: { "application/json": { schema: {
        type: "object", required: ["data"], properties: { data: { type: "object", required: ["start", "end", "summary", "models"], properties: {
          start: { type: "string", format: "date-time" }, end: { type: "string", format: "date-time" },
          summary: { $ref: "#/components/schemas/ThroughputStats" },
          models: { type: "array", items: { allOf: [{ $ref: "#/components/schemas/ThroughputStats" }, { type: "object", required: ["model"], properties: { model: { type: ["string", "null"] } } }] } },
        } } },
      } } } } },
    } },
    "/analytics/users": { get: { summary: "Per-user usage summary", parameters: [...ANALYTICS_WINDOW, ...ANALYTICS_SELECTION], responses: { "200": { description: "User summaries" } } } },
    "/analytics/groups": { get: { summary: "Current-membership group summary", description: "With groupId, only those groups; with userId alone, the groups of those users. Only the usage of the selected people counts.", parameters: [...ANALYTICS_WINDOW, ...ANALYTICS_SELECTION], responses: { "200": { description: "Group summaries" } } } },
    "/analytics/groups/{groupId}/user-burndowns": { get: { summary: "Per-user balance trajectories for a group", parameters: [{ name: "groupId", in: "path", required: true, schema: { type: "string" } }, ...ANALYTICS_WINDOW, BUCKET], responses: { "200": { description: "Per-user balance series" } } } },
  },
};

export interface ManagementApiOptions {
  /**
   * A principal that in-process code has already established, used instead of
   * the request's management key or session. Only aigctl inside the gateway
   * container sets it; the HTTP server never does.
   */
  principal?: ManagementPrincipal;
}

export async function handleManagementApi(request: Request, options: ManagementApiOptions = {}): Promise<Response> {
  const requestId = request.headers.get("x-request-id") || crypto.randomUUID();
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/management\/v1/, "") || "/";
  if (path === "/openapi.json" && request.method === "GET") return response(requestId, OPENAPI);
  const trusted = options.principal;
  const authorize = async (scope: ManagementScope): Promise<ManagementPrincipal> => trusted ? requireScope(trusted, scope) : requireManagementPrincipal(request, scope);
  try {
    let match: RegExpMatchArray | null;
    if (path === "/users" && request.method === "GET") {
      await authorize("users.read"); const { limit, offset } = pagination(url);
      const search = url.searchParams.get("search")?.trim();
      const where = search ? or(...[userTable.username, userTable.email, userTable.name].map((column) => ilike(column, containsPattern(search)))) : undefined;
      const [users, totals, memberships] = await Promise.all([
        db.select({ user: userTable, monthlySpendRemaining: monthlySpendRemainingQuery() }).from(userTable).where(where).orderBy(asc(userTable.username)).limit(limit).offset(offset),
        db.select({ value: count() }).from(userTable).where(where),
        db.select({ userId: groupMembersTable.userId, id: groupsTable.id, name: groupsTable.name, role: groupMembersTable.role }).from(groupMembersTable).innerJoin(groupsTable, eq(groupMembersTable.groupId, groupsTable.id)),
      ]);
      return response(requestId, { data: users.map(({ user, monthlySpendRemaining }) => userDto(user, memberships.filter((entry) => entry.userId === user.id), numberOrNull(monthlySpendRemaining))), pagination: { limit, offset, total: totals[0]?.value ?? 0 } });
    }
    if (path === "/users" && request.method === "POST") {
      const principal = await authorize("users.write");
      const user = await createLocalUser(await body(request), principal, requestId);
      // A new account has spent nothing yet.
      return response(requestId, { data: userDto(user, [], user.monthlySpendLimit) }, 201);
    }
    if ((match = path.match(/^\/users\/([^/]+)$/)) && request.method === "GET") {
      await authorize("users.read"); const id = decodeURIComponent(match[1]!);
      const [row, memberships] = await Promise.all([
        db.select({ user: userTable, monthlySpendRemaining: monthlySpendRemainingQuery() }).from(userTable).where(eq(userTable.id, id)).limit(1).then((rows) => rows[0]),
        db.select({ id: groupsTable.id, name: groupsTable.name, role: groupMembersTable.role }).from(groupMembersTable).innerJoin(groupsTable, eq(groupMembersTable.groupId, groupsTable.id)).where(eq(groupMembersTable.userId, id)),
      ]);
      return row ? response(requestId, { data: userDto(row.user, memberships, numberOrNull(row.monthlySpendRemaining)) }) : failure(requestId, 404, "not_found", "User not found");
    }
    if ((match = path.match(/^\/users\/([^/]+)$/)) && request.method === "PATCH") {
      const principal = await authorize("users.write");
      const user = await updateUser(decodeURIComponent(match[1]!), await body(request), principal, requestId);
      return user ? response(requestId, { data: userDto(user, [], await monthlySpendRemainingOf(user.id)) }) : failure(requestId, 404, "not_found", "User not found");
    }
    if ((match = path.match(/^\/users\/([^/]+)$/)) && request.method === "DELETE") {
      const principal = await authorize("users.write");
      return await deleteUser(decodeURIComponent(match[1]!), principal, requestId) ? response(requestId, { success: true }) : failure(requestId, 404, "not_found", "User not found");
    }
    if ((match = path.match(/^\/users\/([^/]+)\/api-keys$/)) && request.method === "GET") {
      await authorize("api-keys.read"); const userId = decodeURIComponent(match[1]!);
      const [user] = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.id, userId)).limit(1);
      if (!user) return failure(requestId, 404, "not_found", "User not found");
      const keys = await db.select().from(apiKeysTable).where(eq(apiKeysTable.userId, userId)).orderBy(desc(apiKeysTable.createdAt));
      return response(requestId, { data: keys.map(({ keyHash: _, ...key }) => key) });
    }
    if ((match = path.match(/^\/users\/([^/]+)\/api-keys$/)) && request.method === "POST") {
      const principal = await authorize("api-keys.write"); const userId = decodeURIComponent(match[1]!);
      const data = await body<{ name: string; scopes?: string[]; expiresAt?: string; replaceExisting?: boolean }>(request);
      const [user] = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.id, userId)).limit(1);
      if (!user) return failure(requestId, 404, "not_found", "User not found");
      const name = data.name?.trim();
      if (!name || name.length > 100) return failure(requestId, 400, "validation_error", "API key name must contain 1 to 100 characters");
      const scopes = userApiKeyScopes(data.scopes ?? ["ai.invoke", "models.read", "credits.read"]);
      const expiresAt = data.expiresAt ? new Date(data.expiresAt) : null;
      if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date())) return failure(requestId, 400, "validation_error", "Expiry must be a future date");
      if (data.replaceExisting) {
        await db.update(apiKeysTable).set({ enabled: false, revokedAt: new Date() }).where(and(eq(apiKeysTable.userId, userId), eq(apiKeysTable.name, name)));
      }
      const rawKey = generateUserApiKey();
      const [key] = await db.insert(apiKeysTable).values({ userId, name, keyHash: await hashApiKey(rawKey), keyPrefix: rawKey.slice(0, 13), scopes, expiresAt }).returning();
      await audit(principal, requestId, "api_key.provisioned", "api_key", key!.id, { userId, name, scopes, replacedExisting: data.replaceExisting === true });
      const { keyHash: _, ...publicKey } = key!;
      return response(requestId, { data: { ...publicKey, key: rawKey } }, 201);
    }
    if ((match = path.match(/^\/users\/([^/]+)\/api-keys\/([^/]+)$/)) && request.method === "DELETE") {
      const principal = await authorize("api-keys.write"); const userId = decodeURIComponent(match[1]!); const keyId = decodeURIComponent(match[2]!);
      const [key] = await db.update(apiKeysTable).set({ enabled: false, revokedAt: new Date() }).where(and(eq(apiKeysTable.id, keyId), eq(apiKeysTable.userId, userId))).returning();
      if (!key) return failure(requestId, 404, "not_found", "API key not found");
      await audit(principal, requestId, "api_key.revoked", "api_key", keyId, { userId });
      return response(requestId, { success: true });
    }
    if ((match = path.match(/^\/users\/([^/]+)\/(enable|disable)$/)) && request.method === "POST") {
      const principal = await authorize("users.write");
      const user = await updateUser(decodeURIComponent(match[1]!), { enabled: match[2] === "enable" }, principal, requestId);
      return user ? response(requestId, { data: userDto(user, [], await monthlySpendRemainingOf(user.id)) }) : failure(requestId, 404, "not_found", "User not found");
    }
    if ((match = path.match(/^\/users\/([^/]+)\/password$/)) && request.method === "POST") {
      const principal = await authorize("users.write"); const data = await body<{ password: string; mustChangePassword?: boolean }>(request);
      return await setUserPassword(decodeURIComponent(match[1]!), data.password, data.mustChangePassword ?? true, principal, requestId) ? response(requestId, { success: true }) : failure(requestId, 404, "not_found", "User not found");
    }
    if ((match = path.match(/^\/users\/([^/]+)\/groups$/)) && request.method === "PUT") {
      const principal = await authorize("users.write"); const data = await body<{ groupIds: string[] }>(request);
      if (!Array.isArray(data.groupIds) || data.groupIds.some((id) => typeof id !== "string")) return failure(requestId, 400, "validation_error", "groupIds must be an array of group IDs");
      return await setUserGroups(decodeURIComponent(match[1]!), data.groupIds, principal, requestId) ? response(requestId, { success: true }) : failure(requestId, 404, "not_found", "User not found");
    }
    if (path === "/users/monthly-reset" && request.method === "POST") {
      const principal = await authorize("users.write"); const result = await resetCredits();
      await audit(principal, requestId, "credits.monthly_reset.manual", "users", null, result);
      return response(requestId, { data: result });
    }

    if (path === "/groups" && request.method === "GET") {
      await authorize("groups.read"); const { limit, offset } = pagination(url);
      const [groups, totals] = await Promise.all([
        db.select({ id: groupsTable.id, name: groupsTable.name, description: groupsTable.description, createdAt: groupsTable.createdAt, memberCount: sql<number>`count(${groupMembersTable.userId})::int` })
          .from(groupsTable).leftJoin(groupMembersTable, eq(groupsTable.id, groupMembersTable.groupId)).groupBy(groupsTable.id).orderBy(asc(groupsTable.name)).limit(limit).offset(offset),
        db.select({ value: count() }).from(groupsTable),
      ]);
      return response(requestId, { data: groups.map((group) => ({ ...group, createdAt: group.createdAt.toISOString() })), pagination: { limit, offset, total: totals[0]?.value ?? 0 } });
    }
    if (path === "/groups" && request.method === "POST") {
      const principal = await authorize("groups.write"); const data = await body<{ name: string; description?: string }>(request);
      if (!data.name?.trim()) return failure(requestId, 400, "validation_error", "Group name is required");
      const [group] = await db.insert(groupsTable).values({ name: data.name.trim(), description: data.description?.trim() || null }).returning();
      await audit(principal, requestId, "group.created", "group", group!.id, { name: group!.name }); return response(requestId, { data: group }, 201);
    }
    if (path === "/groups/bulk-user-update" && request.method === "POST") {
      const principal = await authorize("users.write");
      const data = await body<{ groupIds: string[]; enabled?: boolean; defaultMonthlyCredits?: number; monthlyCreditMode?: MonthlyCreditMode; rolloverCap?: number | null; monthlySpendLimit?: number | null }>(request);
      if (!Array.isArray(data.groupIds) || data.groupIds.some((id) => typeof id !== "string")) return failure(requestId, 400, "validation_error", "groupIds must be an array of group IDs");
      const usersUpdated = await bulkUpdateUsersByGroups(data.groupIds, {
        enabled: data.enabled, defaultMonthlyCredits: data.defaultMonthlyCredits,
        monthlyCreditMode: data.monthlyCreditMode, rolloverCap: data.rolloverCap, monthlySpendLimit: data.monthlySpendLimit,
      }, principal, requestId);
      return response(requestId, { data: { usersUpdated } });
    }
    if ((match = path.match(/^\/groups\/([^/]+)$/)) && request.method === "GET") {
      await authorize("groups.read"); const id = decodeURIComponent(match[1]!);
      const [group] = await db.select().from(groupsTable).where(eq(groupsTable.id, id)).limit(1);
      if (!group) return failure(requestId, 404, "not_found", "Group not found");
      const members = await db.select({
        userId: userTable.id, username: userTable.username, name: userTable.name, email: userTable.email,
        role: groupMembersTable.role, source: groupMembersTable.source, joinedAt: groupMembersTable.joinedAt,
        enabled: userTable.enabled, creditBalance: userTable.creditBalance,
        defaultMonthlyCredits: userTable.defaultMonthlyCredits, monthlyCreditMode: userTable.monthlyCreditMode,
        rolloverCap: userTable.rolloverCap, monthlySpendLimit: userTable.monthlySpendLimit,
      }).from(groupMembersTable).innerJoin(userTable, eq(groupMembersTable.userId, userTable.id)).where(eq(groupMembersTable.groupId, id));
      return response(requestId, { data: { ...group, members } });
    }
    if ((match = path.match(/^\/groups\/([^/]+)$/)) && request.method === "PATCH") {
      const principal = await authorize("groups.write"); const data = await body<{ name?: string; description?: string | null }>(request);
      if (data.name !== undefined && !data.name.trim()) return failure(requestId, 400, "validation_error", "Group name is required");
      const values = { ...(data.name !== undefined ? { name: data.name.trim() } : {}), ...(data.description !== undefined ? { description: data.description?.trim() || null } : {}), updatedAt: new Date() };
      const id = decodeURIComponent(match[1]!);
      const group = await db.transaction(async (tx) => {
        const [changed] = await tx.update(groupsTable).set(values).where(eq(groupsTable.id, id)).returning();
        if (changed) await tx.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action: "group.updated", targetType: "group", targetId: changed.id, requestId, metadata: {} });
        return changed;
      });
      return group ? response(requestId, { data: group }) : failure(requestId, 404, "not_found", "Group not found");
    }
    if ((match = path.match(/^\/groups\/([^/]+)$/)) && request.method === "DELETE") {
      const principal = await authorize("groups.write"); const id = decodeURIComponent(match[1]!);
      const removed = await db.transaction(async (tx) => {
        const rows = await tx.delete(groupsTable).where(eq(groupsTable.id, id)).returning({ id: groupsTable.id });
        if (rows.length) await tx.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action: "group.deleted", targetType: "group", targetId: id, requestId, metadata: {} });
        return rows;
      });
      return removed.length ? response(requestId, { success: true }) : failure(requestId, 404, "not_found", "Group not found");
    }
    if ((match = path.match(/^\/groups\/([^/]+)\/members$/)) && request.method === "POST") {
      const principal = await authorize("groups.write"); const data = await body<{ userId: string; role?: string }>(request);
      if (!data.userId || !["owner", "admin", "member"].includes(data.role ?? "member")) return failure(requestId, 400, "validation_error", "A user and valid membership role are required");
      await db.insert(groupMembersTable).values({ groupId: decodeURIComponent(match[1]!), userId: data.userId, role: data.role ?? "member" });
      await audit(principal, requestId, "group.member.added", "group", decodeURIComponent(match[1]!), { userId: data.userId }); return response(requestId, { success: true }, 201);
    }
    if ((match = path.match(/^\/groups\/([^/]+)\/members\/([^/]+)$/)) && request.method === "PATCH") {
      const principal = await authorize("groups.write"); const data = await body<{ role: string }>(request);
      if (!["owner", "admin", "member"].includes(data.role)) return failure(requestId, 400, "validation_error", "Invalid membership role");
      const changed = await db.update(groupMembersTable).set({ role: data.role }).where(and(eq(groupMembersTable.groupId, decodeURIComponent(match[1]!)), eq(groupMembersTable.userId, decodeURIComponent(match[2]!)))).returning();
      if (!changed.length) return failure(requestId, 404, "not_found", "Membership not found"); await audit(principal, requestId, "group.member.updated", "group", decodeURIComponent(match[1]!), { userId: decodeURIComponent(match[2]!), role: data.role }); return response(requestId, { success: true });
    }
    if ((match = path.match(/^\/groups\/([^/]+)\/members\/([^/]+)$/)) && request.method === "DELETE") {
      const principal = await authorize("groups.write");
      const removed = await db.delete(groupMembersTable).where(and(eq(groupMembersTable.groupId, decodeURIComponent(match[1]!)), eq(groupMembersTable.userId, decodeURIComponent(match[2]!)))).returning();
      if (!removed.length) return failure(requestId, 404, "not_found", "Membership not found"); await audit(principal, requestId, "group.member.removed", "group", decodeURIComponent(match[1]!), { userId: decodeURIComponent(match[2]!) }); return response(requestId, { success: true });
    }

    if (path === "/branding" && request.method === "GET") {
      await authorize("branding.read"); const [settings] = await db.select().from(applicationSettingsTable).where(eq(applicationSettingsTable.id, "main")).limit(1); return response(requestId, { data: settings });
    }
    if (path === "/branding" && request.method === "PUT") {
      const principal = await authorize("branding.write"); const data = await body<any>(request);
      const [current] = await db.select().from(applicationSettingsTable).where(eq(applicationSettingsTable.id, "main")).limit(1);
      if (!current || data.revision !== current.revision) return failure(requestId, 409, "revision_conflict", "Branding configuration has changed");
      if (data.primaryColor && !/^#[0-9a-f]{6}$/i.test(data.primaryColor)) return failure(requestId, 400, "validation_error", "Primary color must be a six-digit hex color");
      const allowed = { productName: data.productName, tagline: data.tagline, logoUrl: data.logoUrl, faviconUrl: data.faviconUrl, primaryColor: data.primaryColor, primaryForegroundColor: data.primaryForegroundColor };
      const values = Object.fromEntries(Object.entries(allowed).filter(([, value]) => value !== undefined));
      const settings = await db.transaction(async (tx) => {
        const [changed] = await tx.update(applicationSettingsTable).set({ ...values, revision: current.revision + 1, updatedAt: new Date() }).where(eq(applicationSettingsTable.id, "main")).returning();
        await tx.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action: "branding.updated", targetType: "application_settings", targetId: "main", requestId, metadata: {} });
        return changed!;
      });
      return response(requestId, { data: settings });
    }
    if (path === "/settings" && request.method === "GET") {
      await authorize("settings.read");
      const [settings] = await db.select({
        revision: applicationSettingsTable.revision,
        remoteImageUrlsEnabled: applicationSettingsTable.remoteImageUrlsEnabled,
        reasoningReplayEnabled: applicationSettingsTable.reasoningReplayEnabled,
      }).from(applicationSettingsTable).where(eq(applicationSettingsTable.id, "main")).limit(1);
      return response(requestId, { data: settings ?? { revision: 1, remoteImageUrlsEnabled: true, reasoningReplayEnabled: true } });
    }
    if (path === "/settings" && request.method === "PUT") {
      const principal = await authorize("settings.write");
      const data = await body<{ revision?: number; remoteImageUrlsEnabled?: unknown; reasoningReplayEnabled?: unknown }>(request);
      const [current] = await db.select().from(applicationSettingsTable).where(eq(applicationSettingsTable.id, "main")).limit(1);
      if (!current || data.revision !== current.revision) return failure(requestId, 409, "revision_conflict", "Settings have changed");
      if (data.remoteImageUrlsEnabled !== undefined && typeof data.remoteImageUrlsEnabled !== "boolean") return failure(requestId, 400, "validation_error", "remoteImageUrlsEnabled must be a boolean");
      if (data.reasoningReplayEnabled !== undefined && typeof data.reasoningReplayEnabled !== "boolean") return failure(requestId, 400, "validation_error", "reasoningReplayEnabled must be a boolean");
      const values = {
        ...(data.remoteImageUrlsEnabled !== undefined && { remoteImageUrlsEnabled: data.remoteImageUrlsEnabled }),
        ...(data.reasoningReplayEnabled !== undefined && { reasoningReplayEnabled: data.reasoningReplayEnabled }),
      };
      const settings = await db.transaction(async (tx) => {
        const [changed] = await tx.update(applicationSettingsTable).set({ ...values, revision: current.revision + 1, updatedAt: new Date() }).where(eq(applicationSettingsTable.id, "main")).returning();
        // Turning replay off also deletes the reasoning stored for it.
        const purged = data.reasoningReplayEnabled === false
          ? (await tx.delete(reasoningReplayEntriesTable)).rowCount ?? 0
          : undefined;
        await tx.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action: "settings.updated", targetType: "application_settings", targetId: "main", requestId, metadata: { ...values, ...(purged !== undefined && { reasoningEntriesDeleted: purged }) } });
        return changed!;
      });
      return response(requestId, { data: { revision: settings.revision, remoteImageUrlsEnabled: settings.remoteImageUrlsEnabled, reasoningReplayEnabled: settings.reasoningReplayEnabled } });
    }
    if ((match = path.match(/^\/branding\/assets\/(logo|favicon)$/)) && request.method === "POST") {
      const principal = await authorize("branding.write"); const bytes = new Uint8Array(await request.arrayBuffer());
      const mime = request.headers.get("content-type")?.split(";", 1)[0] || ""; const kind = match[1]! as "logo" | "favicon";
      try { validateBrandingImage(bytes, mime, kind); } catch (error) { return failure(requestId, 400, "invalid_asset", error instanceof Error ? error.message : "Invalid image"); }
      const digest = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
      const asset = await db.transaction(async (tx) => {
        const [changed] = await tx.insert(brandingAssetsTable).values({ kind, mimeType: mime, bytes: Buffer.from(bytes), byteLength: bytes.byteLength, digest }).onConflictDoUpdate({ target: brandingAssetsTable.kind, set: { mimeType: mime, bytes: Buffer.from(bytes), byteLength: bytes.byteLength, digest, createdAt: new Date() } }).returning();
        await tx.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action: "branding.asset.updated", targetType: "branding_asset", targetId: kind, requestId, metadata: { mime, byteLength: bytes.byteLength, digest } });
        return changed!;
      });
      return response(requestId, { data: { kind, digest, url: `/api/branding/assets/${kind}/${asset.digest}` } }, 201);
    }
    if ((match = path.match(/^\/branding\/assets\/(logo|favicon)$/)) && request.method === "DELETE") {
      const principal = await authorize("branding.write"); const kind = match[1]!;
      await db.transaction(async (tx) => {
        await tx.delete(brandingAssetsTable).where(eq(brandingAssetsTable.kind, kind));
        await tx.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action: "branding.asset.deleted", targetType: "branding_asset", targetId: kind, requestId, metadata: {} });
      });
      return response(requestId, { success: true });
    }

    if (path === "/aws" && request.method === "GET") {
      await authorize("aws.read"); const [aws] = await db.select().from(awsConfigurationTable).where(eq(awsConfigurationTable.id, "main")).limit(1);
      return response(requestId, { data: aws && { revision: aws.revision, defaultRegion: aws.defaultRegion, accessKeyId: maskAccessKey(aws.accessKeyId), secretAccessKey: secretStatus(aws.secretAccessKeyEnvelope), sessionToken: secretStatus(aws.sessionTokenEnvelope), lastTestedAt: aws.lastTestedAt, lastTestSucceeded: aws.lastTestSucceeded, lastTestMessage: aws.lastTestMessage } });
    }
    if (path === "/aws" && request.method === "PUT") {
      const principal = await authorize("aws.write"); const data = await body<any>(request); const [current] = await db.select().from(awsConfigurationTable).where(eq(awsConfigurationTable.id, "main")).limit(1);
      if (!current || data.revision !== current.revision) return failure(requestId, 409, "revision_conflict", "AWS configuration has changed");
      const secretAccessKeyEnvelope = await applySecretWrite(current.secretAccessKeyEnvelope, secretWrite(data.secretAccessKey), "aws:secret-access-key");
      const sessionTokenEnvelope = await applySecretWrite(current.sessionTokenEnvelope, secretWrite(data.sessionToken), "aws:session-token");
      const accessKeyId = data.accessKeyId === undefined ? current.accessKeyId : (data.accessKeyId?.trim() || null);
      if ((accessKeyId && !secretAccessKeyEnvelope) || (!accessKeyId && secretAccessKeyEnvelope)) return failure(requestId, 400, "validation_error", "Access key ID and secret access key must be configured or cleared together");
      const aws = await db.transaction(async (tx) => {
        const [changed] = await tx.update(awsConfigurationTable).set({ accessKeyId, defaultRegion: data.defaultRegion?.trim() || null, secretAccessKeyEnvelope, sessionTokenEnvelope, revision: current.revision + 1, updatedAt: new Date() }).where(eq(awsConfigurationTable.id, "main")).returning();
        await tx.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action: "aws.updated", targetType: "aws_configuration", targetId: "main", requestId, metadata: { configured: Boolean(accessKeyId), defaultRegion: changed!.defaultRegion } });
        return changed!;
      });
      invalidateBedrockClients();
      return response(requestId, { data: { revision: aws.revision, defaultRegion: aws.defaultRegion, accessKeyId: maskAccessKey(aws.accessKeyId), secretAccessKey: secretStatus(aws.secretAccessKeyEnvelope), sessionToken: secretStatus(aws.sessionTokenEnvelope) } });
    }
    if (path === "/aws/test" && request.method === "POST") {
      const principal = await authorize("aws.write"); const data = await body<{ modelId: string; region?: string }>(request); const testedAt = new Date();
      if (!data.modelId?.trim()) return failure(requestId, 400, "validation_error", "A Bedrock model is required for the connection test");
      try { const client = await getBedrockClient(data.region); await client.send(new ConverseCommand({ modelId: data.modelId.trim(), messages: [{ role: "user", content: [{ text: "Reply OK" }] }], inferenceConfig: { maxTokens: 8 } }));
        await db.update(awsConfigurationTable).set({ lastTestedAt: testedAt, lastTestSucceeded: true, lastTestMessage: "Connection succeeded" }).where(eq(awsConfigurationTable.id, "main")); await audit(principal, requestId, "aws.test.succeeded", "aws_configuration", "main", { modelId: data.modelId }); return response(requestId, { success: true, message: "Connection succeeded" });
      } catch (error) { const message = error instanceof ProviderNotConfiguredError ? error.message : "Bedrock connection test failed"; await db.update(awsConfigurationTable).set({ lastTestedAt: testedAt, lastTestSucceeded: false, lastTestMessage: message }).where(eq(awsConfigurationTable.id, "main")); await audit(principal, requestId, "aws.test.failed", "aws_configuration", "main", { modelId: data.modelId }); return failure(requestId, 400, "aws_test_failed", message); }
    }

    if (path === "/vertex" && request.method === "GET") {
      await authorize("vertex.read");
      const [vertex] = await db.select().from(vertexConfigurationTable).where(eq(vertexConfigurationTable.id, "main")).limit(1);
      return response(requestId, { data: vertex && vertexDto(vertex) });
    }
    if (path === "/vertex" && request.method === "PUT") {
      const principal = await authorize("vertex.write"); const data = await body<any>(request);
      const [current] = await db.select().from(vertexConfigurationTable).where(eq(vertexConfigurationTable.id, "main")).limit(1);
      if (!current || data.revision !== current.revision) return failure(requestId, 409, "revision_conflict", "Vertex AI configuration has changed");
      const text = (value: unknown, fallback: string | null) => value === undefined ? fallback : typeof value === "string" ? value.trim() || null : null;
      const projectId = text(data.projectId, current.projectId);
      const defaultLocation = text(data.defaultLocation, current.defaultLocation);
      if (projectId && !isVertexProjectId(projectId)) return failure(requestId, 400, "validation_error", "Project ID must be a Google Cloud project ID or number");
      if (defaultLocation && !isVertexLocation(defaultLocation)) return failure(requestId, 400, "validation_error", "Default location must be global, a multi-region such as eu or us, or a region such as europe-west4");
      const apiKeyEnvelope = await applySecretWrite(current.apiKeyEnvelope, secretWrite(data.apiKey), VERTEX_API_KEY_CONTEXT);
      if (apiKeyEnvelope && !projectId) return failure(requestId, 400, "validation_error", "A project ID is required with an API key");
      const vertex = await db.transaction(async (tx) => {
        const [changed] = await tx.update(vertexConfigurationTable).set({ projectId, defaultLocation, apiKeyEnvelope, revision: current.revision + 1, updatedAt: new Date() }).where(eq(vertexConfigurationTable.id, "main")).returning();
        await tx.insert(auditEventsTable).values({ actorType: principal.actorType, actorId: principal.actorId, action: "vertex.updated", targetType: "vertex_configuration", targetId: "main", requestId, metadata: { configured: Boolean(apiKeyEnvelope), projectId, defaultLocation } });
        return changed!;
      });
      invalidateVertexCredentials();
      return response(requestId, { data: vertexDto(vertex) });
    }
    if (path === "/vertex/test" && request.method === "POST") {
      const principal = await authorize("vertex.write"); const data = await body<{ modelId: string; location?: string }>(request); const testedAt = new Date();
      if (!data.modelId?.trim()) return failure(requestId, 400, "validation_error", "A Vertex AI model is required for the connection test");
      if (data.location && !isVertexLocation(data.location)) return failure(requestId, 400, "validation_error", "Location must be global, a multi-region such as eu or us, or a region such as europe-west4");
      const record = async (succeeded: boolean, message: string) => {
        await db.update(vertexConfigurationTable).set({ lastTestedAt: testedAt, lastTestSucceeded: succeeded, lastTestMessage: message }).where(eq(vertexConfigurationTable.id, "main"));
        await audit(principal, requestId, succeeded ? "vertex.test.succeeded" : "vertex.test.failed", "vertex_configuration", "main", { modelId: data.modelId });
      };
      try {
        const result = await testVertexModel(data.modelId, "Reply OK", data.location);
        const message = `Connection succeeded (${result.location})`;
        await record(true, message);
        return response(requestId, { success: true, message });
      } catch (error) {
        // Vertex's own messages (permission denied, model not found) name no secrets and say what to fix.
        const message = error instanceof VertexNotConfiguredError ? error.message
          : error instanceof VertexApiError ? `Vertex AI connection test failed: ${error.message}`.slice(0, 500)
            : "Vertex AI connection test failed";
        await record(false, message);
        return failure(requestId, 400, "vertex_test_failed", message);
      }
    }

    const catalogMatch = path.match(/^\/(models|model-aliases|model-apps)(?:\/([^/]+))?$/);
    if (catalogMatch) {
      // Models, aliases and apps: the public model catalog (/v1/models).
      const kind = ({ models: "model", "model-aliases": "alias", "model-apps": "app" } as const)[catalogMatch[1] as "models" | "model-aliases" | "model-apps"];
      const label = { model: "Model", alias: "Alias", app: "App" }[kind];
      const id = catalogMatch[2] === undefined ? undefined : decodeURIComponent(catalogMatch[2]);
      const entries = async () => { const view = await loadCatalogView(); return kind === "model" ? view.models : kind === "alias" ? view.aliases : view.apps; };
      const entry = async (entryId: string) => (await entries() as { id: string }[]).find((candidate) => candidate.id === entryId) ?? null;
      if (request.method === "GET" && id === undefined) {
        await authorize("models.read");
        return response(requestId, { data: await entries() });
      }
      if (request.method === "GET") {
        await authorize("models.read"); const found = await entry(id!);
        return found ? response(requestId, { data: found }) : failure(requestId, 404, "not_found", `${label} not found`);
      }
      if (request.method === "POST" && id === undefined) {
        const principal = await authorize("models.write"); const input = await body<unknown>(request);
        const created = kind === "model" ? await createModel(input, principal, requestId) : kind === "alias" ? await createAlias(input, principal, requestId) : await createApp(input, principal, requestId);
        return response(requestId, { data: await entry(created.id) }, 201);
      }
      if (request.method === "PATCH" && id !== undefined) {
        const principal = await authorize("models.write"); const input = await body<unknown>(request);
        if (kind === "model") { if (!await updateModel(id, input, principal, requestId)) return failure(requestId, 404, "not_found", "Model not found"); }
        else if (kind === "alias") await patchAlias(id, input, principal, requestId);
        else await patchApp(id, input, principal, requestId);
        return response(requestId, { data: await entry(id) });
      }
      if (request.method === "DELETE" && id !== undefined) {
        const principal = await authorize("models.write");
        if (kind === "model") { if (!await deleteModel(id, principal, requestId)) return failure(requestId, 404, "not_found", "Model not found"); }
        else await deleteCatalogEntry(kind, id, principal, requestId);
        return response(requestId, { success: true });
      }
    }

    if (path === "/auth/providers" && request.method === "GET") {
      await authorize("auth.read"); const providers = await db.select().from(authProvidersTable).orderBy(asc(authProvidersTable.label));
      return response(requestId, { data: providers.map(({ secretEnvelope, ...provider }) => ({ ...provider, secret: secretStatus(secretEnvelope) })) });
    }
    if (path === "/auth/providers" && request.method === "POST") {
      const principal = await authorize("auth.write"); const data = await body<any>(request);
      if (!["oidc", "trusted_header"].includes(data.type)) return failure(requestId, 400, "validation_error", "Provider type must be oidc or trusted_header");
      if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(data.providerKey ?? "") || !data.label?.trim()) return failure(requestId, 400, "validation_error", "Provider key and label are required");
      if (data.enabled) return failure(requestId, 400, "validation_error", "Create providers disabled, test them, then enable them");
      if (!data.secret?.value) return failure(requestId, 400, "validation_error", "Configure the provider secret");
      if (data.type === "trusted_header" && (!Array.isArray(data.config?.sourceCidrs) || !data.config.sourceCidrs.length)) return failure(requestId, 400, "validation_error", "Trusted-header providers require at least one allowed proxy peer CIDR");
      const secretEnvelope = await applySecretWrite(null, secretWrite(data.secret), `auth-provider:${data.providerKey}`);
      const [provider] = await db.insert(authProvidersTable).values({ type: data.type, providerKey: data.providerKey, label: data.label, enabled: data.enabled ?? false, config: data.config ?? {}, secretEnvelope }).returning();
      invalidateAuthProviderRuntime(); await audit(principal, requestId, "auth.provider.created", "auth_provider", provider!.id, { type: data.type, providerKey: data.providerKey }); const { secretEnvelope: _, ...publicProvider } = provider!; return response(requestId, { data: { ...publicProvider, secret: secretStatus(provider!.secretEnvelope) } }, 201);
    }
    if ((match = path.match(/^\/auth\/providers\/([^/]+)$/)) && request.method === "PATCH") {
      const principal = await authorize("auth.write"); const data = await body<any>(request); const id = decodeURIComponent(match[1]!); const [current] = await db.select().from(authProvidersTable).where(eq(authProvidersTable.id, id)).limit(1);
      if (!current) return failure(requestId, 404, "not_found", "Provider not found"); if (data.revision !== current.revision) return failure(requestId, 409, "revision_conflict", "Provider configuration has changed");
      const secretEnvelope = await applySecretWrite(current.secretEnvelope, secretWrite(data.secret), `auth-provider:${current.providerKey}`);
      if ((data.enabled ?? current.enabled) && !secretEnvelope) return failure(requestId, 400, "validation_error", "Configure the provider secret before enabling it");
      if (data.enabled === true && !current.enabled && !current.lastTestSucceeded) return failure(requestId, 400, "validation_error", "Test the provider successfully before enabling it");
      if (data.enabled === true && !current.enabled && data.config !== undefined && JSON.stringify(data.config) !== JSON.stringify(current.config)) return failure(requestId, 400, "validation_error", "Save and retest configuration changes before enabling the provider");
      if (data.enabled === true && !current.enabled && current.type === "oidc" && typeof (current.config as Record<string, unknown>).authorizationResponseIssuerParameterSupported !== "boolean") return failure(requestId, 400, "validation_error", "Retest OIDC discovery before enabling the provider");
      if (data.enabled === true && !current.enabled && data.secret?.operation !== "preserve" && data.secret !== undefined) return failure(requestId, 400, "validation_error", "Save and retest secret changes before enabling the provider");
      if (current.type === "trusted_header" && (!Array.isArray((data.config ?? current.config)?.sourceCidrs) || !(data.config ?? current.config).sourceCidrs.length)) return failure(requestId, 400, "validation_error", "Trusted-header providers require at least one allowed proxy peer CIDR");
      const configurationChanged = data.config !== undefined && JSON.stringify(data.config) !== JSON.stringify(current.config);
      const secretChanged = data.secret?.operation === "replace" || data.secret?.operation === "clear";
      const [provider] = await db.update(authProvidersTable).set({
        label: data.label?.trim() || current.label, enabled: data.enabled ?? current.enabled, config: data.config ?? current.config, secretEnvelope,
        ...(configurationChanged || secretChanged ? { lastTestSucceeded: null, lastTestMessage: null } : {}),
        revision: current.revision + 1, updatedAt: new Date(),
      }).where(eq(authProvidersTable.id, id)).returning();
      invalidateAuthProviderRuntime(); await audit(principal, requestId, "auth.provider.updated", "auth_provider", id); const { secretEnvelope: _, ...publicProvider } = provider!; return response(requestId, { data: { ...publicProvider, secret: secretStatus(provider!.secretEnvelope) } });
    }
    if ((match = path.match(/^\/auth\/providers\/([^/]+)$/)) && request.method === "DELETE") {
      const principal = await authorize("auth.write"); const id = decodeURIComponent(match[1]!); const removed = await db.delete(authProvidersTable).where(eq(authProvidersTable.id, id)).returning(); if (!removed.length) return failure(requestId, 404, "not_found", "Provider not found"); invalidateAuthProviderRuntime(); await audit(principal, requestId, "auth.provider.deleted", "auth_provider", id); return response(requestId, { success: true });
    }
    if ((match = path.match(/^\/auth\/providers\/([^/]+)\/test$/)) && request.method === "POST") {
      const principal = await authorize("auth.write"); const id = decodeURIComponent(match[1]!); const [provider] = await db.select().from(authProvidersTable).where(eq(authProvidersTable.id, id)).limit(1); if (!provider) return failure(requestId, 404, "not_found", "Provider not found");
      let success = false; let message = "Configuration is incomplete"; let discoveredConfig: Record<string, unknown> | undefined;
      if (provider.type === "oidc") {
        const config = provider.config as any;
        const issuer = typeof config.issuer === "string" ? config.issuer.trim() : "";
        const discoveryUrl = oidcDiscoveryUrl(issuer, typeof config.discoveryUrl === "string" ? config.discoveryUrl : undefined);
        if (!provider.secretEnvelope || !config.clientId || !issuer || !discoveryUrl) message = "Issuer, client ID, and client secret are required";
        else try {
          const discovery = await fetchOidcDiscoveryMetadata(discoveryUrl, issuer);
          success = Boolean(discovery.metadata);
          if (success) {
            const authorizationResponseIssuerParameterSupported = requiresAuthorizationResponseIssuer(discovery.metadata!);
            discoveredConfig = { ...config, authorizationResponseIssuerParameterSupported };
            message = `OIDC discovery and issuer validation succeeded; authorization-response issuer parameter ${authorizationResponseIssuerParameterSupported ? "is required" : "is not advertised"}`;
          } else message = discovery.response.ok ? "OIDC metadata is incomplete or its issuer does not match" : `OIDC discovery returned ${discovery.response.status}`;
        } catch { message = "OIDC discovery request failed"; }
      } else {
        const config = provider.config as any;
        success = Boolean(provider.secretEnvelope && config.subjectHeader && config.emailHeader && Array.isArray(config.sourceCidrs) && config.sourceCidrs.length);
        message = success ? "Trusted-header configuration is complete" : message;
      }
      const configChanged = discoveredConfig !== undefined && JSON.stringify(discoveredConfig) !== JSON.stringify(provider.config);
      await db.update(authProvidersTable).set({
        ...(discoveredConfig ? { config: discoveredConfig } : {}),
        ...(configChanged ? { revision: provider.revision + 1 } : {}),
        lastTestedAt: new Date(), lastTestSucceeded: success, lastTestMessage: message, updatedAt: new Date(),
      }).where(eq(authProvidersTable.id, id));
      if (configChanged) invalidateAuthProviderRuntime();
      await audit(principal, requestId, `auth.provider.test.${success ? "succeeded" : "failed"}`, "auth_provider", id); return response(requestId, { success, message }, success ? 200 : 400);
    }

    if (path === "/management-keys" && request.method === "GET") {
      await authorize("management-keys.read"); const keys = await db.select().from(managementApiKeysTable).orderBy(desc(managementApiKeysTable.createdAt)); return response(requestId, { data: keys.map(({ keyHash: _, ...key }) => key) });
    }
    if (path === "/management-keys" && request.method === "POST") {
      const principal = await authorize("management-keys.write"); const data = await body<{ name: string; scopes: string[]; expiresAt?: string }>(request);
      const expiresAt = data.expiresAt ? new Date(data.expiresAt) : null;
      if (!data.name?.trim() || !data.scopes?.length || data.scopes.some((scope) => !MANAGEMENT_SCOPES.includes(scope as ManagementScope))) return failure(requestId, 400, "validation_error", "Name and valid management scopes are required");
      if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date())) return failure(requestId, 400, "validation_error", "Expiry must be a future date");
      const rawKey = `aigm_${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, ""); const [key] = await db.insert(managementApiKeysTable).values({ name: data.name.trim(), keyHash: await hashApiKey(rawKey), keyPrefix: rawKey.slice(0, 13), scopes: [...new Set(data.scopes)], expiresAt, createdByUserId: principal.userId }).returning();
      await audit(principal, requestId, "management_key.created", "management_api_key", key!.id, { name: key!.name, scopes: key!.scopes }); const { keyHash: _, ...publicKey } = key!; return response(requestId, { data: { ...publicKey, key: rawKey } }, 201);
    }
    if ((match = path.match(/^\/management-keys\/([^/]+)$/)) && request.method === "DELETE") {
      const principal = await authorize("management-keys.write"); const id = decodeURIComponent(match[1]!); const [key] = await db.update(managementApiKeysTable).set({ revokedAt: new Date() }).where(eq(managementApiKeysTable.id, id)).returning(); if (!key) return failure(requestId, 404, "not_found", "Management key not found"); await audit(principal, requestId, "management_key.revoked", "management_api_key", id); return response(requestId, { success: true });
    }
    if (path === "/audit-events" && request.method === "GET") {
      await authorize("audit.read"); const { limit, offset } = pagination(url);
      const action = url.searchParams.get("action")?.trim(); const targetType = url.searchParams.get("targetType")?.trim();
      const clauses = [...(action ? [eq(auditEventsTable.action, action)] : []), ...(targetType ? [eq(auditEventsTable.targetType, targetType)] : [])];
      const where = clauses.length ? and(...clauses) : undefined;
      const [events, totals] = await Promise.all([
        db.select().from(auditEventsTable).where(where).orderBy(desc(auditEventsTable.createdAt)).limit(limit).offset(offset),
        db.select({ value: count() }).from(auditEventsTable).where(where),
      ]);
      return response(requestId, { data: events, pagination: { limit, offset, total: totals[0]?.value ?? 0 } });
    }
    if (path.startsWith("/analytics/") && request.method === "GET") {
      await authorize("usage.read");
      const input = analyticsInput(url);
      if (path === "/analytics/burndown") return response(requestId, { data: await getBalanceBurndown(input.window, input.bucketSize, input.scope) });
      if (path === "/analytics/consumed") return response(requestId, { data: await getCreditsConsumed(input.window, input.bucketSize, input.scope) });
      if (path === "/analytics/by-model") {
        const topN = Number(url.searchParams.get("topN") || 5);
        if (!Number.isInteger(topN) || topN < 1 || topN > 20) return failure(requestId, 400, "validation_error", "topN must be an integer from 1 to 20");
        return response(requestId, { data: await getUsageByModel(input.window, input.bucketSize, input.scope, topN) });
      }
      if (path === "/analytics/model-summary") return response(requestId, { data: await getModelSummary(input.window, input.bucketSize, input.scope) });
      if (path === "/analytics/tokens") return response(requestId, { data: await getTokensConsumed(input.window, input.bucketSize, input.scope) });
      if (path === "/analytics/throughput") return response(requestId, { data: await getThroughput(input.window, input.scope) });
      if (path === "/analytics/users") return response(requestId, { data: await getUserSummary(input.window, input.scope) });
      if (path === "/analytics/groups") return response(requestId, { data: await getGroupSummary(input.window, input.scope) });
      const groupBurndown = path.match(/^\/analytics\/groups\/([^/]+)\/user-burndowns$/);
      if (groupBurndown) return response(requestId, { data: await getGroupUserBurndowns(input.window, input.bucketSize, decodeURIComponent(groupBurndown[1]!)) });
    }
    if (path === "/usage/summary" && request.method === "GET") {
      await authorize("usage.read");
      const requestedDays = Number(url.searchParams.get("days") || 30);
      const days = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), 365) : 30;
      const since = new Date(Date.now() - days * 86_400_000);
      const userId = url.searchParams.get("userId")?.trim(); const groupId = url.searchParams.get("groupId")?.trim();
      const groupUserIds = groupId ? (await db.select({ userId: groupMembersTable.userId }).from(groupMembersTable).where(eq(groupMembersTable.groupId, groupId))).map((row) => row.userId) : null;
      // Ledger debits also represent balance adjustments/resets, not just inference.
      // Keep all events in /usage/events, but use the same metered types as /v1/usage
      // for every summary, including zero-cost requests and legacy inference types.
      const filters = [inArray(creditEventsTable.type, [...METERED_USAGE_EVENT_TYPES]), sql`${creditEventsTable.time} >= ${since}`, ...(userId ? [eq(creditEventsTable.userId, userId)] : []), ...(groupUserIds ? [groupUserIds.length ? inArray(creditEventsTable.userId, groupUserIds) : sql`false`] : [])];
      const where = and(...filters);
      const [summary] = await db.select({
        creditsConsumed: sql<number>`coalesce(sum(${creditEventsTable.creditsConsumed}), 0)::float8`,
        inputTokens: sql<number>`coalesce(sum(${creditEventsTable.inputTokens}), 0)::float8`,
        outputTokens: sql<number>`coalesce(sum(${creditEventsTable.outputTokens}), 0)::float8`,
        requests: sql<number>`count(*)::int`,
      }).from(creditEventsTable).where(where);
      const byModel = await db.select({ model: creditEventsTable.model, creditsConsumed: sql<number>`coalesce(sum(${creditEventsTable.creditsConsumed}), 0)::float8`, requests: sql<number>`count(*)::int` })
        .from(creditEventsTable).where(where).groupBy(creditEventsTable.model).orderBy(desc(sql`coalesce(sum(${creditEventsTable.creditsConsumed}), 0)`)).limit(20);
      const byUser = await db.select({ userId: userTable.id, username: userTable.username, creditsConsumed: sql<number>`coalesce(sum(${creditEventsTable.creditsConsumed}), 0)::float8`, requests: sql<number>`count(*)::int` })
        .from(creditEventsTable).innerJoin(userTable, eq(creditEventsTable.userId, userTable.id)).where(where).groupBy(userTable.id).orderBy(desc(sql`coalesce(sum(${creditEventsTable.creditsConsumed}), 0)`)).limit(50);
      return response(requestId, { data: { days, since: since.toISOString(), userId: userId || null, groupId: groupId || null, ...(summary ?? { creditsConsumed: 0, inputTokens: 0, outputTokens: 0, requests: 0 }), byModel, byUser } });
    }
    if (path === "/usage/events" && request.method === "GET") {
      await authorize("usage.read"); const { limit, offset } = pagination(url);
      const userId = url.searchParams.get("userId")?.trim(); const groupId = url.searchParams.get("groupId")?.trim();
      const groupUserIds = groupId ? (await db.select({ userId: groupMembersTable.userId }).from(groupMembersTable).where(eq(groupMembersTable.groupId, groupId))).map((row) => row.userId) : null;
      const clauses = [...(userId ? [eq(creditEventsTable.userId, userId)] : []), ...(groupUserIds ? [groupUserIds.length ? inArray(creditEventsTable.userId, groupUserIds) : sql`false`] : [])];
      const where = clauses.length ? and(...clauses) : undefined;
      const [events, totals] = await Promise.all([
        db.select({ id: creditEventsTable.id, time: creditEventsTable.time, userId: creditEventsTable.userId, username: userTable.username, source: creditEventsTable.source, type: creditEventsTable.type, model: creditEventsTable.model, description: creditEventsTable.description, creditsAdded: creditEventsTable.creditsAdded, creditsConsumed: creditEventsTable.creditsConsumed, inputTokens: creditEventsTable.inputTokens, outputTokens: creditEventsTable.outputTokens }).from(creditEventsTable).innerJoin(userTable, eq(creditEventsTable.userId, userTable.id)).where(where).orderBy(desc(creditEventsTable.time)).limit(limit).offset(offset),
        db.select({ value: count() }).from(creditEventsTable).where(where),
      ]);
      return response(requestId, { data: events, pagination: { limit, offset, total: totals[0]?.value ?? 0 } });
    }
    return failure(requestId, 404, "not_found", "Management endpoint not found");
  } catch (error) {
    if (error instanceof ManagementAuthError) return failure(requestId, error.status, error.code, error.message);
    if (error instanceof CatalogError) return failure(requestId, error.status, error.status === 404 ? "not_found" : error.status === 409 ? "conflict" : "validation_error", error.message);
    if (error instanceof SyntaxError) return failure(requestId, 400, "invalid_json", "Request body must be valid JSON");
    if (error instanceof URIError) return failure(requestId, 400, "invalid_path", "The request path is not valid percent-encoding");
    if (error instanceof AnalyticsQueryError) return failure(requestId, 400, "validation_error", error.message);
    // Drizzle wraps database errors: its message holds the query and its parameters,
    // which must not reach logs or clients; the cause has the database's reason.
    const databaseError = error instanceof Error && error.cause && typeof error.cause === "object" ? error.cause as { code?: unknown; message?: unknown } : undefined;
    const message = (typeof databaseError?.message === "string" ? databaseError.message : error instanceof Error ? error.message : "Request failed").replace(/\nparams:[\s\S]*$/, "");
    if (databaseError?.code === "23505" || /unique|duplicate/i.test(message)) return failure(requestId, 409, "conflict", "A resource with that normalized identifier already exists");
    if (!databaseError && /final enabled administrator|Credits cannot|Password must|Username must|email address|required|Invalid secret|Select at least|bulk update|selected groups do not exist|Display name|must be a boolean|Role must|must be reset or rollover|must be null or a non-negative amount|Invalid time range|Invalid bucket size/i.test(message)) return failure(requestId, 400, "validation_error", message);
    // aigctl in the gateway container already has the database: tell its operator
    // what failed instead of logging it into their terminal.
    if (trusted) return failure(requestId, 500, "internal_error", `Internal server error: ${message}`);
    console.error("Management API error", { requestId, path, message }); return failure(requestId, 500, "internal_error", "Internal server error");
  }
}
