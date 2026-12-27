import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq } from "drizzle-orm";
import db from "@/db";
import env from "@/env";
import * as schema from "./schema";
import { authOptions } from "./auth-options";
import { getOidcRuntimeProviders } from "./auth-provider-runtime";
import { clientIpOptions } from "./client-ip";
import { userTable } from "./schema";

// The client IP for Better Auth's rate limits and session records.
const ipAddress = clientIpOptions(env.CLIENT_IP_HEADERS, env.TRUSTED_PROXIES);
let authRuntime: { fingerprint: string; instance: ReturnType<typeof buildAuth> } | null = null;

function buildAuth(providers: Awaited<ReturnType<typeof getOidcRuntimeProviders>>) {
  return betterAuth(authOptions(providers, {
    baseUrl: env.BASE_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { user: schema.userTable, session: schema.sessionTable, account: schema.accountTable, verification: schema.verificationTable },
    }),
    ipAddress,
  }));
}

export const auth = buildAuth([]);

export async function getRuntimeAuth() {
  const providers = await getOidcRuntimeProviders();
  const fingerprint = providers.map((provider) => `${provider.id}:${provider.revision}`).join("|");
  if (!authRuntime || authRuntime.fingerprint !== fingerprint) authRuntime = { fingerprint, instance: providers.length ? buildAuth(providers) : auth };
  return authRuntime.instance;
}

export type Session = typeof auth.$Infer.Session;
export async function authenticateRequest(request: Request): Promise<{ userId: string; mustChangePassword: boolean } | null> {
  const runtime = await getRuntimeAuth(); const session = await runtime.api.getSession({ headers: request.headers });
  if (!session) return null;
  const [user] = await db.select({ enabled: userTable.enabled, mustChangePassword: userTable.mustChangePassword }).from(userTable).where(eq(userTable.id, session.user.id)).limit(1);
  return user?.enabled ? { userId: session.user.id, mustChangePassword: user.mustChangePassword } : null;
}
