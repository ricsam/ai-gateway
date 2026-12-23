import db from "@/db";
import { userTable, creditEventsTable, usageRequestReceiptsTable } from "./schema";
import { eq, sql, type SQL } from "drizzle-orm";
import {
  calculateCreditSettlement, creditAdmission, type CreditAdmission, type CreditSettlement,
} from "./credit-settlement";
import { limitedMonthlySpendQuery, monthlySpendRemainingQuery, numberOrNull } from "./monthly-spend";
import { currentUtcMonthRange } from "./usage-contract";

export async function checkBalance(userId: string): Promise<number> {
  const user = await db
    .select({ creditBalance: userTable.creditBalance })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .then((rows) => rows[0]);
  return user?.creditBalance ?? 0;
}

/** Whether a user may start an inference request: a positive balance, and under their monthly spend limit. */
export async function checkCreditAdmission(userId: string, now = new Date()): Promise<CreditAdmission> {
  const [account] = await db.select({
    balance: userTable.creditBalance,
    monthlySpendLimit: userTable.monthlySpendLimit,
    monthlySpend: limitedMonthlySpendQuery(now),
  }).from(userTable).where(eq(userTable.id, userId)).limit(1);
  return creditAdmission({
    balance: account?.balance ?? 0,
    monthlySpendLimit: account?.monthlySpendLimit ?? null,
    monthlySpend: numberOrNull(account?.monthlySpend) ?? 0,
    periodEnd: currentUtcMonthRange(now).endExclusive,
  });
}

export interface CostBreakdown {
  total: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWrite5mCost: number;
  cacheWrite1hCost: number;
}

/** What a response costs that isn't charged, whatever tokens it reports. */
export const NO_COST: CostBreakdown = { total: 0, inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWrite5mCost: 0, cacheWrite1hCost: 0 };

/**
 * The most characters of a request ID that the ledger keeps: its index takes
 * about 2,700 bytes, and a character of a header is at most 2 bytes.
 */
const LEDGER_REQUEST_ID_LENGTH = 1_000;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Add an event to the ledger at `time`, or at the first free microsecond after
 * it, and return when. The ledger's unique index allows a request ID once per
 * time, and calls with the same ID can settle in the same millisecond.
 */
async function addLedgerEvent(tx: Tx, event: Omit<typeof creditEventsTable.$inferInsert, "time">, time: Date): Promise<SQL> {
  for (let microseconds = 0; ; microseconds++) {
    const at = sql`${time}::timestamptz + ${microseconds} * INTERVAL '1 microsecond'`;
    const [added] = await tx.insert(creditEventsTable).values({ ...event, time: at })
      .onConflictDoNothing({ target: [creditEventsTable.requestId, creditEventsTable.time] })
      .returning({ id: creditEventsTable.id });
    if (added) return at;
  }
}

/**
 * Charge a user for a call and record it in the ledger.
 *
 * `settlementId` is the gateway's own ID of the call, created when its request
 * arrives. A call is settled once: doing it again returns the first settlement.
 * `requestId` is for tracing only. It can come from the client, so several
 * calls can have the same one, and each of them is charged.
 */
export async function deductCredits(params: {
  userId: string;
  amount: number;
  type: "chat" | "api";
  description: string;
  settlementId: string;
  requestId?: string;
  apiKeyId?: string;
  source?: "api" | "playground";
  modelId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  // Cost breakdown fields
  inputCost?: number;
  outputCost?: number;
  cacheReadCost?: number;
  cacheWrite5mCost?: number;
  cacheWrite1hCost?: number;
}): Promise<CreditSettlement> {
  if (!Number.isFinite(params.amount) || params.amount < 0) throw new Error("Credit deduction must be finite and non-negative");
  const { settlementId } = params;

  return await db.transaction(async (tx) => {
    // A normal PostgreSQL receipt table provides global settlement-id uniqueness;
    // Timescale hypertable unique constraints must include their time column.
    const [claimed] = await tx.insert(usageRequestReceiptsTable).values({
      settlementId,
      userId: params.userId,
      requestedAmount: params.amount,
    }).onConflictDoNothing().returning({ settlementId: usageRequestReceiptsTable.settlementId });

    if (!claimed) {
      const [existing] = await tx.select().from(usageRequestReceiptsTable)
        .where(eq(usageRequestReceiptsTable.settlementId, settlementId)).limit(1).for("update");
      if (!existing || existing.status !== "complete" || existing.creditsCharged === null || existing.balanceAfter === null || existing.partiallyCharged === null) {
        throw new Error("The call's first settlement is still pending");
      }
      if (existing.userId !== params.userId || Math.abs(existing.requestedAmount - params.amount) > 1e-8) {
        throw new Error("The call was already settled for another amount or user");
      }
      return {
        actualCost: existing.requestedAmount,
        creditsCharged: existing.creditsCharged,
        balanceAfter: existing.balanceAfter,
        partiallyCharged: existing.partiallyCharged,
      };
    }

    // Serialize settlements per user so concurrent completions see the latest balance
    // and, under a monthly spend limit, every earlier settlement of the month.
    const user = await tx
      .select({ creditBalance: userTable.creditBalance, monthlySpendLimit: userTable.monthlySpendLimit })
      .from(userTable)
      .where(eq(userTable.id, params.userId))
      .limit(1)
      .for("update")
      .then((rows) => rows[0]);

    if (!user) throw new Error("User not found");

    const eventId = crypto.randomUUID();
    const eventTime = new Date();
    let spendAllowance = Number.POSITIVE_INFINITY;
    if (user.monthlySpendLimit !== null) {
      // A statement after the lock, so its snapshot includes every settlement committed before it.
      // The limit less the month's spend is computed in NUMERIC, then converted once.
      const [row] = await tx.select({ remaining: monthlySpendRemainingQuery(eventTime) }).from(userTable).where(eq(userTable.id, params.userId)).limit(1);
      spendAllowance = numberOrNull(row?.remaining) ?? Number.POSITIVE_INFINITY;
    }
    const settlement = calculateCreditSettlement(user.creditBalance, params.amount, spendAllowance);

    await tx.update(userTable).set({ creditBalance: settlement.balanceAfter }).where(eq(userTable.id, params.userId));

    const recordedAt = await addLedgerEvent(tx, {
      id: eventId,
      userId: params.userId,
      requestId: (params.requestId ?? settlementId).slice(0, LEDGER_REQUEST_ID_LENGTH),
      apiKeyId: params.apiKeyId,
      source: params.source ?? (params.type === "chat" ? "playground" : "api"),
      creditsConsumed: settlement.creditsCharged,
      creditsAdded: 0,
      type: "usage",
      description: params.description,
      model: params.modelId,
      inputTokens: params.inputTokens ?? 0,
      outputTokens: params.outputTokens ?? 0,
      cacheReadTokens: params.cacheReadTokens ?? 0,
      cacheWrite5mTokens: params.cacheWrite5mTokens ?? 0,
      cacheWrite1hTokens: params.cacheWrite1hTokens ?? 0,
      inputCost: params.inputCost ?? 0,
      outputCost: params.outputCost ?? 0,
      cacheReadCost: params.cacheReadCost ?? 0,
      cacheWrite5mCost: params.cacheWrite5mCost ?? 0,
      cacheWrite1hCost: params.cacheWrite1hCost ?? 0,
    }, eventTime);

    await tx.update(usageRequestReceiptsTable).set({
      status: "complete",
      creditsCharged: settlement.creditsCharged,
      balanceAfter: settlement.balanceAfter,
      partiallyCharged: settlement.partiallyCharged,
      eventId,
      eventTime: recordedAt,
      completedAt: new Date(),
    }).where(eq(usageRequestReceiptsTable.settlementId, settlementId));

    return settlement;
  });
}

export async function addCredits(params: {
  userId: string;
  amount: number;
  type: "monthly_reset" | "admin_adjustment";
  description: string;
}): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .update(userTable)
      .set({ creditBalance: sql`${userTable.creditBalance} + ${params.amount}` })
      .where(eq(userTable.id, params.userId));

    await tx.insert(creditEventsTable).values({
      userId: params.userId,
      requestId: crypto.randomUUID(),
      source: "system",
      creditsAdded: Math.max(0, params.amount),
      creditsConsumed: Math.abs(Math.min(0, params.amount)),
      type: params.type,
      description: params.description,
    });
  });
}

export interface CostParams {
  inputTokens: number;
  outputTokens: number;
  inputPricePerMTok: number;
  outputPricePerMTok: number;
  cacheReadTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  cacheReadPricePerMTok?: number;
  cacheWrite5mPricePerMTok?: number;
  cacheWrite1hPricePerMTok?: number;
}

export function calculateCost(
  inputTokens: number,
  outputTokens: number,
  inputPricePerMTok: number,
  outputPricePerMTok: number,
): number;
export function calculateCost(params: CostParams): number;
export function calculateCost(
  inputTokensOrParams: number | CostParams,
  outputTokens?: number,
  inputPricePerMTok?: number,
  outputPricePerMTok?: number,
): number {
  // Handle legacy signature for backward compatibility
  if (typeof inputTokensOrParams === "number") {
    return (inputTokensOrParams * inputPricePerMTok! + outputTokens! * outputPricePerMTok!) / 1_000_000;
  }

  // New params-based signature with cache support
  const params = inputTokensOrParams;
  const baseCost = params.inputTokens * params.inputPricePerMTok + params.outputTokens * params.outputPricePerMTok;
  
  let cacheCost = 0;
  if (params.cacheReadTokens && params.cacheReadPricePerMTok) {
    cacheCost += params.cacheReadTokens * params.cacheReadPricePerMTok;
  }
  if (params.cacheWrite5mTokens && params.cacheWrite5mPricePerMTok) {
    cacheCost += params.cacheWrite5mTokens * params.cacheWrite5mPricePerMTok;
  }
  if (params.cacheWrite1hTokens && params.cacheWrite1hPricePerMTok) {
    cacheCost += params.cacheWrite1hTokens * params.cacheWrite1hPricePerMTok;
  }

  return (baseCost + cacheCost) / 1_000_000;
}

/**
 * Calculate cost breakdown with individual cost components.
 * Returns total and per-token-type costs.
 */
export function calculateCostBreakdown(params: CostParams): CostBreakdown {
  const inputCost = (params.inputTokens * params.inputPricePerMTok) / 1_000_000;
  const outputCost = (params.outputTokens * params.outputPricePerMTok) / 1_000_000;
  
  let cacheReadCost = 0;
  let cacheWrite5mCost = 0;
  let cacheWrite1hCost = 0;
  
  if (params.cacheReadTokens && params.cacheReadPricePerMTok) {
    cacheReadCost = (params.cacheReadTokens * params.cacheReadPricePerMTok) / 1_000_000;
  }
  if (params.cacheWrite5mTokens && params.cacheWrite5mPricePerMTok) {
    cacheWrite5mCost = (params.cacheWrite5mTokens * params.cacheWrite5mPricePerMTok) / 1_000_000;
  }
  if (params.cacheWrite1hTokens && params.cacheWrite1hPricePerMTok) {
    cacheWrite1hCost = (params.cacheWrite1hTokens * params.cacheWrite1hPricePerMTok) / 1_000_000;
  }

  const total = inputCost + outputCost + cacheReadCost + cacheWrite5mCost + cacheWrite1hCost;

  return {
    total,
    inputCost,
    outputCost,
    cacheReadCost,
    cacheWrite5mCost,
    cacheWrite1hCost,
  };
}
