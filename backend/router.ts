import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { createRouter, Status } from "@richie-rpc/server";
import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import db from "@/db";
import { contract } from "@/shared/contract";
import { requireAdmin } from "./admin-guard";
import { aliasResponse, appResponse, catalogErrorResponse, createModel, deleteCatalogEntry, deleteModel, loadModelCatalog, modelResponse, saveAlias, saveApp, updateModel, type CatalogActor } from "./model-alias-service";
import { listAvailableModels } from "./model-catalog";
import { modelReasoningMetadata } from "./model-routing";
import { authenticateRequest } from "./auth";
import { updateUser } from "./user-service";
import type { ManagementPrincipal } from "./management-auth";
import { addCredits, calculateCost } from "./credit-service";
import { monthlySpendRemainingQuery, numberOrNull } from "./monthly-spend";
import { generateUserApiKey, hashApiKey } from "./api-key-utils";
import resetCredits from "./jobs/reset-credits";
import { getBedrockClient } from "./bedrock";
import { testVertexModel } from "./vertex";
import {
  analyticsScope,
  getBalanceBurndown,
  getCreditsConsumed,
  getGroupSummary,
  getGroupUserBurndowns,
  getModelSummary,
  getTokensConsumed,
  getUsageByModel,
  getUserSummary,
  parseAnalyticsWindow,
  type AnalyticsScope,
} from "./analytics-service";
import { getThroughput } from "./throughput-service";
import {
  apiKeysTable,
  creditEventsTable,
  modelsTable,
  groupMembersTable,
  groupsTable,
  userTable,
} from "./schema";

interface RouterContext { getUserId: () => string }
const groupRoleValues = new Set(["owner", "admin", "member"]);
function adminPrincipal(userId: string): ManagementPrincipal { return { actorType: "user", actorId: userId, userId, scopes: new Set(["*"]) }; }
function adminActor(userId: string): CatalogActor { return { actorType: "user", actorId: userId }; }
function requestIdOf(request: Request): string { return request.headers.get("x-request-id") || crypto.randomUUID(); }

async function usageLogs(userId: string, rawLimit?: string, rawOffset?: string) {
  const limit = Math.min(Math.max(Number(rawLimit ?? 20), 1), 100);
  const offset = Math.max(Number(rawOffset ?? 0), 0);
  const [events, totalRows, running] = await Promise.all([
    db.select().from(creditEventsTable).where(eq(creditEventsTable.userId, userId))
      .orderBy(desc(creditEventsTable.time), desc(creditEventsTable.id)).limit(limit).offset(offset),
    db.select({ count: count() }).from(creditEventsTable).where(eq(creditEventsTable.userId, userId)),
    db.executeRaw<{ id: string; balance_after: string }>(`
      SELECT id, SUM(credits_added - credits_consumed) OVER (PARTITION BY user_id ORDER BY time, id) AS balance_after
      FROM credit_events WHERE user_id = $1
    `, [userId]),
  ]);
  const balances = new Map(running.rows.map((row) => [row.id, Number(row.balance_after)]));
  return {
    logs: events.map((event) => ({
      id: event.id, creditsAdded: event.creditsAdded, creditsConsumed: event.creditsConsumed,
      balanceAfter: balances.get(event.id) ?? 0, type: event.type, source: event.source,
      description: event.description, model: event.model, inputTokens: event.inputTokens,
      outputTokens: event.outputTokens, cacheReadTokens: event.cacheReadTokens,
      cacheWrite5mTokens: event.cacheWrite5mTokens, cacheWrite1hTokens: event.cacheWrite1hTokens,
      inputCost: event.inputCost, outputCost: event.outputCost, cacheReadCost: event.cacheReadCost,
      cacheWrite5mCost: event.cacheWrite5mCost, cacheWrite1hCost: event.cacheWrite1hCost,
      time: event.time.toISOString(),
    })),
    total: totalRows[0]?.count ?? 0,
  };
}

/** The query's selection: repeated userId and groupId parameters arrive as arrays. */
function selection(query: { userId?: string | string[]; groupId?: string | string[] }): AnalyticsScope {
  const list = (value?: string | string[]) => (value === undefined ? [] : [value].flat());
  return analyticsScope(list(query.userId), list(query.groupId));
}

const windowOf = parseAnalyticsWindow;
const own = (context: RouterContext): AnalyticsScope => ({ userIds: [context.getUserId()] });

function analyticsFailure(error: unknown) {
  return { status: Status.BadRequest, body: { error: error instanceof Error ? error.message : "Analytics query failed" } };
}

export const router = createRouter<typeof contract, RouterContext>(contract, {
  getProfile: async ({ context }) => {
    const [row] = await db.select({ user: userTable, monthlySpendRemaining: monthlySpendRemainingQuery() })
      .from(userTable).where(eq(userTable.id, context.getUserId())).limit(1);
    if (!row) return { status: Status.Unauthorized, body: { error: "User not found" } };
    const { user } = row;
    return { status: Status.OK, body: {
      id: user.id, name: user.name, email: user.email, creditBalance: user.creditBalance,
      defaultMonthlyCredits: user.defaultMonthlyCredits, role: user.role as "user" | "admin",
      monthlyCreditMode: user.monthlyCreditMode, rolloverCap: user.rolloverCap,
      monthlySpendLimit: user.monthlySpendLimit, monthlySpendRemaining: user.monthlySpendLimit === null ? null : numberOrNull(row.monthlySpendRemaining),
    } };
  },

  getModels: async () => {
    const models = await listAvailableModels();
    return { status: Status.OK, body: models.map((entry) => {
      const { upstream: model, modelId, name } = entry;
      return {
        modelId, displayName: name, provider: model.provider,
        ...modelReasoningMetadata(entry),
        maxTokens: model.contextWindow ?? undefined, maxOutputTokens: model.maxOutputTokens,
        inputPricePerMTok: model.inputPricePerMTok, outputPricePerMTok: model.outputPricePerMTok,
        cacheReadPricePerMTok: model.cacheReadPricePerMTok ?? undefined,
        cacheWrite5mPricePerMTok: model.cacheWrite5mPricePerMTok ?? undefined,
        cacheWrite1hPricePerMTok: model.cacheWrite1hPricePerMTok ?? undefined,
      };
    }) };
  },

  getUserUsageLogs: async ({ query, context }) => ({
    status: Status.OK,
    body: await usageLogs(context.getUserId(), query.limit, query.offset),
  }),

  getAnalyticsBurndown: async ({ query, context }) => {
    try { return { status: Status.OK, body: await getBalanceBurndown(windowOf(query), query.bucketSize, own(context)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  getAnalyticsConsumed: async ({ query, context }) => {
    try { return { status: Status.OK, body: { data: await getCreditsConsumed(windowOf(query), query.bucketSize, own(context)) } }; }
    catch (error) { return analyticsFailure(error); }
  },
  getAnalyticsByModel: async ({ query, context }) => {
    try { return { status: Status.OK, body: await getUsageByModel(windowOf(query), query.bucketSize, own(context), Number(query.topN ?? 5)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  getAnalyticsModelSummary: async ({ query, context }) => {
    try { return { status: Status.OK, body: await getModelSummary(windowOf(query), query.bucketSize, own(context)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  getAnalyticsTokensConsumed: async ({ query, context }) => {
    try { return { status: Status.OK, body: await getTokensConsumed(windowOf(query), query.bucketSize, own(context)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  getAnalyticsThroughput: async ({ query, context }) => {
    try { return { status: Status.OK, body: await getThroughput(windowOf(query), own(context)) }; }
    catch (error) { return analyticsFailure(error); }
  },

  listApiKeys: async ({ context }) => {
    const keys = await db.select().from(apiKeysTable).where(and(
      eq(apiKeysTable.userId, context.getUserId()), eq(apiKeysTable.enabled, true),
    )).orderBy(desc(apiKeysTable.createdAt));
    return { status: Status.OK, body: keys.map((key) => ({
      id: key.id, name: key.name, keyPrefix: key.keyPrefix, scopes: key.scopes,
      lastUsedAt: key.lastUsedAt?.toISOString() ?? null, expiresAt: key.expiresAt?.toISOString() ?? null,
      createdAt: key.createdAt.toISOString(),
    })) };
  },

  createApiKey: async ({ body, context }) => {
    const scopes = body.scopes ?? ["ai.invoke", "models.read", "credits.read"];
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
    if (expiresAt && expiresAt <= new Date()) return { status: Status.BadRequest, body: { error: "Expiry must be in the future" } };
    const rawKey = generateUserApiKey();
    const keyHash = await hashApiKey(rawKey);
    const [key] = await db.insert(apiKeysTable).values({
      userId: context.getUserId(), name: body.name, keyHash, keyPrefix: rawKey.slice(0, 13), scopes, expiresAt,
    }).returning();
    return { status: Status.Created, body: {
      id: key!.id, name: key!.name, keyPrefix: key!.keyPrefix, key: rawKey, scopes: key!.scopes,
      expiresAt: key!.expiresAt?.toISOString() ?? null, createdAt: key!.createdAt.toISOString(),
    } };
  },

  deleteApiKey: async ({ params, context }) => {
    const [key] = await db.select({ id: apiKeysTable.id }).from(apiKeysTable).where(and(
      eq(apiKeysTable.id, params.id), eq(apiKeysTable.userId, context.getUserId()),
    )).limit(1);
    if (!key) return { status: Status.NotFound, body: { error: "API key not found" } };
    await db.update(apiKeysTable).set({ enabled: false, revokedAt: new Date() }).where(eq(apiKeysTable.id, key.id));
    return { status: Status.OK, body: { success: true } };
  },

  adminListAliases: async ({ request }) => {
    await requireAdmin(request);
    return { status: Status.OK, body: (await loadModelCatalog()).aliases.map(aliasResponse) };
  },
  adminCreateAlias: async ({ body, request }) => {
    const actor = await requireAdmin(request);
    try { return { status: Status.Created, body: await saveAlias(body, undefined, adminActor(actor.id), requestIdOf(request)) }; }
    catch (error) { return catalogErrorResponse(error); }
  },
  adminUpdateAlias: async ({ body, params, request }) => {
    const actor = await requireAdmin(request);
    try { return { status: Status.OK, body: await saveAlias(body, params.id, adminActor(actor.id), requestIdOf(request)) }; }
    catch (error) { return catalogErrorResponse(error); }
  },
  adminDeleteAlias: async ({ params, request }) => {
    const actor = await requireAdmin(request);
    try { return { status: Status.OK, body: await deleteCatalogEntry("alias", params.id, adminActor(actor.id), requestIdOf(request)) }; }
    catch (error) { return catalogErrorResponse(error); }
  },
  adminListApps: async ({ request }) => {
    await requireAdmin(request);
    return { status: Status.OK, body: (await loadModelCatalog()).apps.map(appResponse) };
  },
  adminCreateApp: async ({ body, request }) => {
    const actor = await requireAdmin(request);
    try { return { status: Status.Created, body: await saveApp(body, undefined, adminActor(actor.id), requestIdOf(request)) }; }
    catch (error) { return catalogErrorResponse(error); }
  },
  adminUpdateApp: async ({ body, params, request }) => {
    const actor = await requireAdmin(request);
    try { return { status: Status.OK, body: await saveApp(body, params.id, adminActor(actor.id), requestIdOf(request)) }; }
    catch (error) { return catalogErrorResponse(error); }
  },
  adminDeleteApp: async ({ params, request }) => {
    const actor = await requireAdmin(request);
    try { return { status: Status.OK, body: await deleteCatalogEntry("app", params.id, adminActor(actor.id), requestIdOf(request)) }; }
    catch (error) { return catalogErrorResponse(error); }
  },

  adminListModels: async ({ request }) => {
    await requireAdmin(request);
    const models = await db.select().from(modelsTable).orderBy(asc(modelsTable.name));
    return { status: Status.OK, body: models.map(modelResponse) };
  },

  adminCreateModel: async ({ body, request }) => {
    const actor = await requireAdmin(request);
    try { return { status: Status.Created, body: modelResponse(await createModel(body, adminActor(actor.id), requestIdOf(request))) }; }
    catch (error) { return catalogErrorResponse(error); }
  },

  adminUpdateModel: async ({ params, body, request }) => {
    const actor = await requireAdmin(request);
    try {
      const model = await updateModel(params.id, body, adminActor(actor.id), requestIdOf(request));
      if (!model) return { status: Status.NotFound, body: { error: "Model not found" } };
      return { status: Status.OK, body: modelResponse(model) };
    } catch (error) { return catalogErrorResponse(error); }
  },

  adminDeleteModel: async ({ params, request }) => {
    const actor = await requireAdmin(request);
    try {
      if (!await deleteModel(params.id, adminActor(actor.id), requestIdOf(request))) return { status: Status.NotFound, body: { error: "Model not found" } };
      return { status: Status.OK, body: { success: true } };
    } catch (error) { return catalogErrorResponse(error); }
  },

  adminTestModel: async ({ body, request }) => {
    await requireAdmin(request);
    try {
      if (body.provider === "vertex") {
        const result = await testVertexModel(body.modelId, body.prompt, body.region);
        return { status: Status.OK, body: {
          success: true, response: result.text, inputTokens: result.inputTokens, outputTokens: result.outputTokens,
          cost: calculateCost(result.inputTokens, result.outputTokens, body.inputPricePerMTok, body.outputPricePerMTok),
        } };
      }
      const client: BedrockRuntimeClient = await getBedrockClient(body.region);
      const response = await client.send(new ConverseCommand({
        modelId: body.modelId,
        messages: [{ role: "user", content: [{ text: body.prompt }] }],
        inferenceConfig: { maxTokens: 256 },
      }));
      const inputTokens = response.usage?.inputTokens ?? 0;
      const outputTokens = response.usage?.outputTokens ?? 0;
      const text = response.output?.message?.content?.map((part) => part.text ?? "").join("") ?? "";
      return { status: Status.OK, body: {
        success: true, response: text, inputTokens, outputTokens,
        cost: calculateCost(inputTokens, outputTokens, body.inputPricePerMTok, body.outputPricePerMTok),
      } };
    } catch (error) {
      return { status: Status.BadRequest, body: { error: error instanceof Error ? error.message : "Model test failed" } };
    }
  },

  adminListUsers: async ({ request }) => {
    await requireAdmin(request);
    const users = await db.select().from(userTable).orderBy(asc(userTable.email));
    const memberships = await db.select({
      userId: groupMembersTable.userId, groupId: groupsTable.id, groupName: groupsTable.name, role: groupMembersTable.role,
    }).from(groupMembersTable).innerJoin(groupsTable, eq(groupMembersTable.groupId, groupsTable.id));
    return { status: Status.OK, body: users.map((user) => ({
      id: user.id, name: user.name, email: user.email, role: user.role as "user" | "admin",
      creditBalance: user.creditBalance, defaultMonthlyCredits: user.defaultMonthlyCredits,
      enabled: user.enabled, createdAt: user.createdAt.toISOString(),
      groups: memberships.filter((entry) => entry.userId === user.id).map((entry) => ({
        id: entry.groupId, name: entry.groupName, role: entry.role as "owner" | "admin" | "member",
      })),
    })) };
  },

  adminGetUserUsageLogs: async ({ params, query, request }) => {
    await requireAdmin(request);
    const [user] = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.id, params.id)).limit(1);
    if (!user) return { status: Status.NotFound, body: { error: "User not found" } };
    return { status: Status.OK, body: await usageLogs(params.id, query.limit, query.offset) };
  },

  adminGetAnalyticsBurndown: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await getBalanceBurndown(windowOf(query), query.bucketSize, selection(query)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  adminGetAnalyticsConsumed: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: { data: await getCreditsConsumed(windowOf(query), query.bucketSize, selection(query)) } }; }
    catch (error) { return analyticsFailure(error); }
  },
  adminGetAnalyticsByModel: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await getUsageByModel(windowOf(query), query.bucketSize, selection(query), Number(query.topN ?? 5)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  adminGetAnalyticsModelSummary: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await getModelSummary(windowOf(query), query.bucketSize, selection(query)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  adminGetAnalyticsTokensConsumed: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await getTokensConsumed(windowOf(query), query.bucketSize, selection(query)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  adminGetAnalyticsThroughput: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await getThroughput(windowOf(query), selection(query)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  adminGetAnalyticsUserSummary: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await getUserSummary(windowOf(query), selection(query)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  adminGetAnalyticsGroupSummary: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await getGroupSummary(windowOf(query), selection(query)) }; }
    catch (error) { return analyticsFailure(error); }
  },
  adminGetGroupUserBurndowns: async ({ query, request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await getGroupUserBurndowns(windowOf(query), query.bucketSize, query.groupId) }; }
    catch (error) { return analyticsFailure(error); }
  },

  adminUpdateUserCredits: async ({ params, body, request }) => {
    await requireAdmin(request);
    const [user] = await db.select().from(userTable).where(eq(userTable.id, params.id)).limit(1);
    if (!user) return { status: Status.NotFound, body: { error: "User not found" } };
    if (body.defaultMonthlyCredits !== undefined) {
      await db.update(userTable).set({ defaultMonthlyCredits: body.defaultMonthlyCredits }).where(eq(userTable.id, params.id));
    }
    if (body.creditBalance !== undefined && body.creditBalance !== user.creditBalance) {
      await addCredits({ userId: user.id, amount: body.creditBalance - user.creditBalance, type: "admin_adjustment", description: "Administrator adjusted balance" });
    }
    return { status: Status.OK, body: { success: true } };
  },

  adminUpdateUser: async ({ params, body, request }) => {
    await requireAdmin(request);
    try {
      const actor = await requireAdmin(request);
      const updated = await updateUser(params.id, body, adminPrincipal(actor.id), request.headers.get("x-request-id") || crypto.randomUUID());
      if (!updated) return { status: Status.NotFound, body: { error: "User not found" } };
    } catch (error) {
      return { status: Status.BadRequest, body: { error: error instanceof Error ? error.message : "Unsafe administrator update" } };
    }
    return { status: Status.OK, body: { success: true } };
  },

  adminRunMonthlyReset: async ({ request }) => {
    try { await requireAdmin(request); return { status: Status.OK, body: await resetCredits() }; }
    catch (error) { return { status: Status.BadRequest, body: { error: error instanceof Error ? error.message : "Reset failed" } }; }
  },

  adminListGroups: async ({ request }) => {
    await requireAdmin(request);
    const groups = await db.select({
      id: groupsTable.id, name: groupsTable.name, description: groupsTable.description, createdAt: groupsTable.createdAt,
      memberCount: sql<number>`count(${groupMembersTable.userId})::int`,
    }).from(groupsTable).leftJoin(groupMembersTable, eq(groupMembersTable.groupId, groupsTable.id))
      .groupBy(groupsTable.id).orderBy(asc(groupsTable.name));
    return { status: Status.OK, body: groups.map((group) => ({ ...group, createdAt: group.createdAt.toISOString() })) };
  },

  adminCreateGroup: async ({ body, request }) => {
    await requireAdmin(request);
    const [group] = await db.insert(groupsTable).values(body).returning();
    return { status: Status.Created, body: { id: group!.id, name: group!.name, description: group!.description, createdAt: group!.createdAt.toISOString() } };
  },

  adminDeleteGroup: async ({ params, request }) => {
    await requireAdmin(request);
    const removed = await db.delete(groupsTable).where(eq(groupsTable.id, params.id)).returning({ id: groupsTable.id });
    if (!removed.length) return { status: Status.NotFound, body: { error: "Group not found" } };
    return { status: Status.OK, body: { success: true } };
  },

  adminGetGroup: async ({ params, request }) => {
    await requireAdmin(request);
    const [group] = await db.select().from(groupsTable).where(eq(groupsTable.id, params.id)).limit(1);
    if (!group) return { status: Status.NotFound, body: { error: "Group not found" } };
    const members = await db.select({
      userId: userTable.id, name: userTable.name, email: userTable.email, role: groupMembersTable.role, joinedAt: groupMembersTable.joinedAt,
    }).from(groupMembersTable).innerJoin(userTable, eq(groupMembersTable.userId, userTable.id))
      .where(eq(groupMembersTable.groupId, group.id));
    return { status: Status.OK, body: {
      id: group.id, name: group.name, description: group.description, createdAt: group.createdAt.toISOString(),
      members: members.map((member) => ({ ...member, role: member.role as "owner" | "admin" | "member", joinedAt: member.joinedAt.toISOString() })),
    } };
  },

  adminAddGroupMember: async ({ params, body, request }) => {
    await requireAdmin(request);
    if (!groupRoleValues.has(body.role)) return { status: Status.BadRequest, body: { error: "Invalid group role" } };
    try {
      await db.insert(groupMembersTable).values({ groupId: params.id, userId: body.userId, role: body.role });
      return { status: Status.Created, body: { success: true } };
    } catch { return { status: Status.BadRequest, body: { error: "Could not add group member" } }; }
  },

  adminUpdateGroupMember: async ({ params, body, request }) => {
    await requireAdmin(request);
    const changed = await db.update(groupMembersTable).set({ role: body.role }).where(and(
      eq(groupMembersTable.groupId, params.id), eq(groupMembersTable.userId, params.userId),
    )).returning({ userId: groupMembersTable.userId });
    if (!changed.length) return { status: Status.NotFound, body: { error: "Membership not found" } };
    return { status: Status.OK, body: { success: true } };
  },

  adminRemoveGroupMember: async ({ params, request }) => {
    await requireAdmin(request);
    const removed = await db.delete(groupMembersTable).where(and(
      eq(groupMembersTable.groupId, params.id), eq(groupMembersTable.userId, params.userId),
    )).returning({ userId: groupMembersTable.userId });
    if (!removed.length) return { status: Status.NotFound, body: { error: "Membership not found" } };
    return { status: Status.OK, body: { success: true } };
  },
}, {
  basePath: "/api/router",
  async context(request) {
    const current = await authenticateRequest(request);
    return { getUserId() { if (!current) throw new UnauthorizedError(); return current.userId; } };
  },
});

export class UnauthorizedError extends Error { constructor() { super("Unauthorized"); } }
