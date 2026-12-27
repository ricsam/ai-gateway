import type { BetterAuthOptions } from "better-auth";

export interface OidcEmailLinkingProvider {
  providerKey: string;
  linkExistingUsersByEmail: boolean;
}

/**
 * Email-based linking is intentionally fail-closed. It is available only when
 * the sole enabled OIDC provider has been explicitly trusted for migration.
 */
export function trustedEmailLinkingProviders(providers: OidcEmailLinkingProvider[]): string[] {
  if (providers.length !== 1 || !providers[0]?.linkExistingUsersByEmail) return [];
  return [providers[0].providerKey];
}

type AccountLinkingOptions = NonNullable<NonNullable<BetterAuthOptions["account"]>["accountLinking"]>;

/**
 * Better Auth's account linking for the enabled OIDC providers. Implicit linking stays off unless the
 * sole enabled provider is trusted to link existing users by email, and that provider links them
 * whether or not their email is verified locally. Better Auth 1.7 links only verified local users by
 * default (`requireLocalEmailVerified`), so that no one's sign-in is linked into an account that someone
 * else registered at their address. That refused exactly the users a migration links: imported
 * users, created with `email_verified` false, and users from a provider that sends no
 * `email_verified` claim, such as Microsoft Entra ID. The gateway has no public registration, and the
 * administrator who turns on linking trusts this provider with the addresses of the existing users.
 */
export function oidcAccountLinking(providers: OidcEmailLinkingProvider[]): AccountLinkingOptions {
  const trustedProviders = trustedEmailLinkingProviders(providers);
  const linkByEmail = trustedProviders.length > 0;
  return {
    disableImplicitLinking: !linkByEmail,
    trustedProviders,
    // Deprecated in Better Auth 1.7.x, whose next minor is to require verified local users always. An
    // upgrade that removes the option fails to typecheck here, and one that ignores it fails the
    // sign-in tests in oidc-account-linking.test.ts.
    requireLocalEmailVerified: !linkByEmail,
  };
}
