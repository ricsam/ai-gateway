import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter, type MemoryDB } from "better-auth/adapters/memory";
import { authOptions } from "./auth-options";
import type { OidcRuntimeProvider } from "./auth-provider-runtime";
import { oidcAccountLinking, trustedEmailLinkingProviders } from "./oidc-account-linking";

describe("OIDC email account linking", () => {
  test("trusts the sole enabled provider only when explicitly configured", () => {
    expect(trustedEmailLinkingProviders([{ providerKey: "entra", linkExistingUsersByEmail: true }])).toEqual(["entra"]);
  });

  test("remains disabled by default", () => {
    expect(trustedEmailLinkingProviders([{ providerKey: "entra", linkExistingUsersByEmail: false }])).toEqual([]);
    expect(trustedEmailLinkingProviders([])).toEqual([]);
  });

  test("fails closed when multiple providers are enabled", () => {
    expect(trustedEmailLinkingProviders([
      { providerKey: "entra", linkExistingUsersByEmail: true },
      { providerKey: "other", linkExistingUsersByEmail: true },
    ])).toEqual([]);
  });

  test("lets only the trusted provider link users whose email is not verified locally", () => {
    expect(oidcAccountLinking([{ providerKey: "entra", linkExistingUsersByEmail: true }]))
      .toEqual({ disableImplicitLinking: false, trustedProviders: ["entra"], requireLocalEmailVerified: false });
    for (const providers of [
      [],
      [{ providerKey: "entra", linkExistingUsersByEmail: false }],
      [{ providerKey: "entra", linkExistingUsersByEmail: true }, { providerKey: "other", linkExistingUsersByEmail: true }],
    ]) {
      expect(oidcAccountLinking(providers)).toEqual({ disableImplicitLinking: true, trustedProviders: [], requireLocalEmailVerified: true });
    }
  });
});

const BASE_URL = "http://gateway.test";
const CLIENT_ID = "ai-gateway";

/**
 * A stand-in OpenID provider: discovery, signing keys and a token endpoint that redeems each code the
 * test hands out for an ES256 ID token. Better Auth runs its whole callback against it: the state, the
 * code exchange, the ID token's signature, issuer, audience and nonce, and then account linking.
 */
async function startIdentityProvider() {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "test-key", alg: "ES256", use: "sig" };
  const encode = (value: string | ArrayBuffer) => Buffer.from(typeof value === "string" ? value : new Uint8Array(value)).toString("base64url");
  const idToken = async (claims: Record<string, unknown>) => {
    const signed = `${encode(JSON.stringify({ alg: "ES256", kid: "test-key", typ: "JWT" }))}.${encode(JSON.stringify(claims))}`;
    return `${signed}.${encode(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(signed)))}`;
  };
  const codes = new Map<string, Record<string, unknown>>();
  let issuer = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/.well-known/openid-configuration") return Response.json({
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`,
        response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["ES256"],
      });
      if (pathname === "/keys") return Response.json({ keys: [jwk] });
      if (pathname === "/token" && request.method === "POST") {
        const code = new URLSearchParams(await request.text()).get("code") ?? "";
        const claims = codes.get(code);
        codes.delete(code);
        if (!claims) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ access_token: crypto.randomUUID(), token_type: "Bearer", expires_in: 3600, id_token: await idToken(claims) });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  issuer = `http://127.0.0.1:${server.port}`;
  return {
    issuer,
    /** A code that the token endpoint redeems for an ID token with these claims. */
    authorize(claims: Record<string, unknown>) {
      const code = crypto.randomUUID();
      codes.set(code, claims);
      return code;
    },
    stop: () => server.stop(true),
  };
}

type IdentityProvider = Awaited<ReturnType<typeof startIdentityProvider>>;

function oidcProvider(issuer: string, settings: Partial<OidcRuntimeProvider> = {}): OidcRuntimeProvider {
  return {
    id: "provider-entra", providerKey: "entra", label: "Microsoft Entra ID", revision: 1,
    issuer, discoveryUrl: `${issuer}/.well-known/openid-configuration`, clientId: CLIENT_ID, clientSecret: "client-secret",
    scopes: ["openid", "profile", "email"], pkce: true, requireAuthorizationResponseIssuer: false,
    autoProvision: false, linkExistingUsersByEmail: true,
    claims: { subject: "sub", email: "email", name: "name", username: "preferred_username" },
    ...settings,
  };
}

/** A user created before the provider, such as one imported into the database: unverified and without accounts. */
function placeholderUser(settings: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    id: "placeholder-user", name: "Ada Lovelace", email: "ada@example.com", emailVerified: false, image: null,
    username: "ada", displayUsername: "ada", role: "user", creditBalance: 25, defaultMonthlyCredits: 10,
    enabled: true, mustChangePassword: false, createdAt: now, updatedAt: now, ...settings,
  };
}

/** The gateway's Better Auth configuration for these providers, on an in-memory database holding these users. */
function gatewayAuth(providers: OidcRuntimeProvider[], users: Record<string, unknown>[]) {
  const database: MemoryDB = { user: users, session: [], account: [], verification: [] };
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  return { auth: betterAuth(authOptions(providers, { baseUrl: BASE_URL, secret, database: memoryAdapter(database) })), database };
}

/** Signs in through the provider as the sign-in page does, and returns where Better Auth's callback redirects. */
async function signIn(auth: ReturnType<typeof gatewayAuth>["auth"], identityProvider: IdentityProvider, identity: Record<string, unknown>) {
  const start = await auth.handler(new Request(`${BASE_URL}/api/auth/sign-in/social`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE_URL },
    body: JSON.stringify({ provider: "entra", callbackURL: `${BASE_URL}/chat`, errorCallbackURL: `${BASE_URL}/?error=oidc`, requestSignUp: true }),
  }));
  expect(start.status).toBe(200);
  const authorization = new URL((await start.json() as { url: string }).url);
  const now = Math.floor(Date.now() / 1000);
  const code = identityProvider.authorize({
    iss: identityProvider.issuer, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: authorization.searchParams.get("nonce"), ...identity,
  });
  const callback = new URL(`${BASE_URL}/api/auth/callback/entra`);
  callback.searchParams.set("code", code);
  callback.searchParams.set("state", authorization.searchParams.get("state") ?? "");
  const cookie = start.headers.getSetCookie().map((header) => header.split(";")[0]).join("; ");
  const response = await auth.handler(new Request(callback, { headers: { cookie } }));
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location") ?? "", BASE_URL);
}

describe("OIDC sign-in linking existing users by email", () => {
  let identityProvider: IdentityProvider;
  beforeAll(async () => { identityProvider = await startIdentityProvider(); });
  afterAll(() => identityProvider.stop());

  const ada = { sub: "entra-subject-of-ada", email: "Ada@Example.com", name: "Ada Lovelace", preferred_username: "ada@example.com" };

  for (const [provider, claims] of [
    ["verifies the email", { email_verified: true }],
    ["sends no email_verified claim, as Microsoft Entra ID does", {}],
  ] as const) {
    test(`links a user whose email is not verified locally when the provider ${provider}`, async () => {
      const { auth, database } = gatewayAuth([oidcProvider(identityProvider.issuer)], [placeholderUser()]);

      expect((await signIn(auth, identityProvider, { ...ada, ...claims })).href).toBe(`${BASE_URL}/chat`);
      expect(database.account).toMatchObject([{ providerId: "entra", accountId: ada.sub, userId: "placeholder-user" }]);
      expect(database.session).toMatchObject([{ userId: "placeholder-user" }]);
      expect(database.user).toMatchObject([{ id: "placeholder-user", username: "ada", creditBalance: 25, role: "user" }]);

      // Later sign-ins find the user by the stored subject.
      expect((await signIn(auth, identityProvider, { ...ada, ...claims })).href).toBe(`${BASE_URL}/chat`);
      expect(database.account).toHaveLength(1);
      expect(database.user).toHaveLength(1);
    });
  }

  test("still links a user whose email is verified locally", async () => {
    const { auth, database } = gatewayAuth([oidcProvider(identityProvider.issuer)], [placeholderUser({ emailVerified: true })]);

    expect((await signIn(auth, identityProvider, ada)).href).toBe(`${BASE_URL}/chat`);
    expect(database.account).toMatchObject([{ providerId: "entra", accountId: ada.sub, userId: "placeholder-user" }]);
  });

  test("links no user by email when the provider is not trusted for it", async () => {
    const { auth, database } = gatewayAuth([oidcProvider(identityProvider.issuer, { linkExistingUsersByEmail: false })], [placeholderUser({ emailVerified: true })]);

    expect((await signIn(auth, identityProvider, { ...ada, email_verified: true })).searchParams.getAll("error")).toContain("account_not_linked");
    expect(database.account).toEqual([]);
    expect(database.session).toEqual([]);
  });

  test("links no user by email while another OIDC provider is enabled", async () => {
    const { auth, database } = gatewayAuth([
      oidcProvider(identityProvider.issuer),
      oidcProvider(identityProvider.issuer, { id: "provider-other", providerKey: "other", label: "Other" }),
    ], [placeholderUser({ emailVerified: true })]);

    expect((await signIn(auth, identityProvider, { ...ada, email_verified: true })).searchParams.getAll("error")).toContain("account_not_linked");
    expect(database.account).toEqual([]);
    expect(database.session).toEqual([]);
  });
});
