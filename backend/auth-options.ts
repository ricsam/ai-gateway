import type { BetterAuthOptions } from "better-auth";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { username } from "better-auth/plugins/username";
import type { OidcRuntimeProvider } from "./auth-provider-runtime";
import type { ClientIpOptions } from "./client-ip";
import { oidcAccountLinking } from "./oidc-account-linking";
import { oidcAccountSubject, oidcIssuerPolicyPlugin } from "./oidc-identity";

/** What a deployment gives Better Auth: where it is served, its secret and its database. */
export interface AuthDeployment {
  /** The gateway's BASE_URL; Better Auth is served under its /api/auth. */
  baseUrl: string;
  secret: string;
  database: BetterAuthOptions["database"];
  /** Where Better Auth reads each request's client IP from (CLIENT_IP_HEADERS, TRUSTED_PROXIES). */
  ipAddress?: ClientIpOptions;
}

/**
 * The gateway's Better Auth configuration for the enabled OIDC providers. It reads no environment and
 * opens no database, so tests run the same configuration on an in-memory database.
 */
export function authOptions(providers: OidcRuntimeProvider[], deployment: AuthDeployment) {
  return {
    secret: deployment.secret,
    baseURL: new URL("/api/auth", `${deployment.baseUrl}/`).toString(),
    ...(deployment.ipAddress ? { advanced: { ipAddress: deployment.ipAddress } } : {}),
    database: deployment.database,
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 128, requireEmailVerification: false },
    account: { accountLinking: oidcAccountLinking(providers) },
    user: { additionalFields: {
      role: { type: "string", required: false, defaultValue: "user", input: false, returned: true },
      creditBalance: { type: "number", required: false, defaultValue: 0, input: false, returned: true },
      defaultMonthlyCredits: { type: "number", required: false, defaultValue: 0, input: false, returned: true },
      enabled: { type: "boolean", required: false, defaultValue: true, input: false, returned: true },
      mustChangePassword: { type: "boolean", required: false, defaultValue: false, input: false, returned: true },
    } },
    plugins: [
      username({ minUsernameLength: 3, maxUsernameLength: 40, usernameValidator: (value) => /^[a-z0-9][a-z0-9._-]*$/i.test(value), usernameNormalization: (value) => value.trim().toLowerCase() }),
      ...(providers.length ? [oidcIssuerPolicyPlugin(providers, `${deployment.baseUrl}/`), genericOAuth({ config: providers.map((provider) => ({
        providerId: provider.providerKey, name: provider.label, discoveryUrl: provider.discoveryUrl,
        requireIdTokenVerification: true, clientId: provider.clientId,
        clientSecret: provider.clientSecret, scopes: provider.scopes, pkce: provider.pkce,
        disableImplicitSignUp: true, disableSignUp: !provider.autoProvision, overrideUserInfo: false,
        accountSubject: oidcAccountSubject(provider.claims.subject),
        mapProfileToUser: (profile: Record<string, unknown>) => {
          const claim = (name: string) => profile[name];
          const emailValue = claim(provider.claims.email);
          const nameValue = claim(provider.claims.name);
          const usernameValue = claim(provider.claims.username);
          const email = typeof emailValue === "string" ? emailValue.trim().toLowerCase() : undefined;
          const preferred = typeof usernameValue === "string" ? usernameValue : email?.split("@")[0];
          const username = `${(preferred || "external").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 24) || "external"}-${crypto.randomUUID().slice(0, 8)}`;
          return {
            email,
            emailVerified: profile.email_verified === true,
            name: typeof nameValue === "string" ? nameValue : email,
            image: typeof profile.picture === "string" ? profile.picture : undefined,
            username,
            displayUsername: preferred || username,
          } as never;
        },
      })) })] : []),
    ],
  } satisfies BetterAuthOptions;
}
