/**
 * Postgres storage for Gemini thought signatures (see
 * openai-proxy/vertex.ts). Vertex AI returns a signature with the first tool
 * call of a turn and with answers, rejects a tool call sent back without its
 * signature, and OpenAI-format clients drop them. Entries live for days, like
 * replayed reasoning, because sessions resume after breaks; each use extends
 * their life.
 */
import { and, eq, inArray, lt, gt } from "drizzle-orm";
import db from "./db";
import { thoughtSignaturesTable } from "./schema";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Entries expire after this long without being sent back. */
export const THOUGHT_SIGNATURE_TTL_MS = 7 * DAY_MS;
/** Uses extend an entry's life at most once a day. */
const REFRESH_INTERVAL_MS = DAY_MS;
/** Larger signatures are not stored (they are a few kilobytes). */
export const MAX_THOUGHT_SIGNATURE_BYTES = 1024 * 1024;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const CLEANUP_BATCH = 500;

export interface SignatureScope { userId: string; modelId: string }

/** Unexpired signatures of one user and upstream model, by lookup key. Extends the life of those it finds. */
export async function loadThoughtSignatures(scope: SignatureScope, keys: readonly string[], now = new Date()): Promise<Map<string, string>> {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return new Map();
  const table = thoughtSignaturesTable;
  const where = and(eq(table.userId, scope.userId), eq(table.modelId, scope.modelId), inArray(table.lookupKey, unique));
  const rows = await db.select({ lookupKey: table.lookupKey, signature: table.signature }).from(table)
    .where(and(where, gt(table.expiresAt, now)));
  if (rows.length > 0) {
    const expiresAt = new Date(now.getTime() + THOUGHT_SIGNATURE_TTL_MS);
    await db.update(table).set({ expiresAt }).where(and(
      where, inArray(table.lookupKey, rows.map((row) => row.lookupKey)),
      lt(table.expiresAt, new Date(expiresAt.getTime() - REFRESH_INTERVAL_MS)),
    ));
  }
  return new Map(rows.map((row) => [row.lookupKey, row.signature]));
}

/** Store the signatures of a response; a later one under the same key replaces the earlier one. */
export async function saveThoughtSignatures(scope: SignatureScope, signatures: ReadonlyMap<string, string>, now = new Date()): Promise<void> {
  const entries = [...signatures].filter(([, signature]) => Buffer.byteLength(signature) <= MAX_THOUGHT_SIGNATURE_BYTES);
  if (entries.length === 0) return;
  const expiresAt = new Date(now.getTime() + THOUGHT_SIGNATURE_TTL_MS);
  const table = thoughtSignaturesTable;
  for (const [lookupKey, signature] of entries) {
    await db.insert(table)
      .values({ userId: scope.userId, modelId: scope.modelId, lookupKey, signature, createdAt: now, expiresAt })
      .onConflictDoUpdate({ target: [table.userId, table.modelId, table.lookupKey], set: { signature, createdAt: now, expiresAt } });
  }
}

/** Delete expired signatures in small batches; returns how many were deleted. */
export async function deleteExpiredThoughtSignatures(): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < 200; batch++) {
    const result = await db.executeRaw(
      "DELETE FROM thought_signatures WHERE ctid IN (SELECT ctid FROM thought_signatures WHERE expires_at < now() LIMIT $1)",
      [CLEANUP_BATCH],
    );
    deleted += result.rowCount;
    if (result.rowCount < CLEANUP_BATCH) break;
  }
  return deleted;
}

/** Periodically delete expired signatures (queries already ignore them). */
export function startThoughtSignatureCleanup() {
  const run = () => void deleteExpiredThoughtSignatures()
    .then((deleted) => { if (deleted > 0) console.log(`[thought-signatures] Deleted ${deleted} expired entries`); })
    .catch((error: unknown) => console.error("[thought-signatures] Cleanup failed:", error instanceof Error ? error.message : error));
  const first = setTimeout(run, 90_000);
  const interval = setInterval(run, CLEANUP_INTERVAL_MS);
  return { stop() { clearTimeout(first); clearInterval(interval); } };
}
