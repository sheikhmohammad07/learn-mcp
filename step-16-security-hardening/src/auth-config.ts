import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { getOrgAdapter } from "better-auth/plugins/organization";
import { fetchClientMetadataResource } from "./cimd-fetch";

export type AuthSettings = {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  SSO_TRUSTED_IDP_ORIGINS?: string;
  AUTH_DB?: D1Database;
};

export async function lookupMembership(database: D1Database, userId: string, organizationId: string) {
  return database.prepare(
    "SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2 LIMIT 1",
  )
    .bind(userId, organizationId)
    .first<{ role: string }>();
}

// An allowlist of identity-provider origins, as a comma-separated setting.
// Better Auth fetches a company's discovery document from the issuer URL an
// admin typed, so only origins we have vetted may be fetched: the same rule
// the Client ID Metadata Document fetcher follows.
function parseTrustedIdpOrigins(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const url = new URL(entry);
    const isPlainHttpsOrigin =
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === "";
    if (!isPlainHttpsOrigin) {
      throw new Error(
        "SSO_TRUSTED_IDP_ORIGINS must be a comma-separated list of HTTPS origins, for example https://acme.okta.com.",
      );
    }
    return url.origin;
  });
}

// A company admin may register the company's identity provider. Anyone else
// may not, whatever endpoint they call.
export async function isCompanyAdmin(database: D1Database, userId: string) {
  const row = await database.prepare(
    "SELECT role FROM member WHERE userId = ?1 AND role IN ('admin', 'owner') LIMIT 1",
  )
    .bind(userId)
    .first<{ role: string }>();
  return row !== null;
}

export function createAuth(settings: AuthSettings) {
  if (typeof settings.BETTER_AUTH_SECRET !== "string" || settings.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters.");
  }
  const authUrl = new URL(settings.BETTER_AUTH_URL);
  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(authUrl.hostname);
  if (
    (authUrl.protocol !== "https:" && !(authUrl.protocol === "http:" && isLoopback)) ||
    authUrl.username !== "" ||
    authUrl.password !== "" ||
    authUrl.pathname !== "/" ||
    authUrl.search !== "" ||
    authUrl.hash !== ""
  ) {
    throw new Error("BETTER_AUTH_URL must be an HTTPS origin (HTTP is allowed only for loopback development).");
  }
  const origin = authUrl.origin;
  // Better Auth publishes the auth route as its OAuth issuer because the
  // provider is mounted at basePath. The OAuth access token's `iss` must match
  // this path-based issuer when requireMcpAuth validates it.
  const issuer = new URL("/api/auth", origin).toString();
  const resource = new URL("/mcp", origin).toString();
  const database = settings.AUTH_DB;
  const getDatabase = (): D1Database => {
    if (!database) throw new Error("D1 is required when Better Auth handles a request.");
    return database;
  };

  const findMembership = (userId: string, organizationId: string) =>
    lookupMembership(getDatabase(), userId, organizationId);

  const organizationOptions = {
    creatorRole: "admin",
    requireEmailVerificationOnInvitation: true,
    organizationHooks: {
      beforeAcceptInvitation: async ({ invitation, user }: {
        invitation: { email: string };
        user: { email: string; emailVerified: boolean };
      }) => {
        const matches = user.email.trim().toLowerCase() === invitation.email.trim().toLowerCase();
        if (!user.emailVerified || !matches) {
          throw new APIError("FORBIDDEN", { message: "A signed-in account with a verified matching email is required to accept this invitation." });
        }
      },
      afterCreateOrganization: async ({ organization }: { organization: { id: string } }) => {
        if (!database) return;
        await database.prepare(
          "INSERT INTO tenants (org_id, tier) VALUES (?1, 'shared') ON CONFLICT (org_id) DO NOTHING",
        )
          .bind(organization.id)
          .run();
      },
    },
  } as const;
  const organizationPlugin = organization(organizationOptions);

  let createPersonalOrganization: (user: { id: string; name: string }) => Promise<void> = async () => {};

  const auth = betterAuth({
  appName: "Stockroom",
  baseURL: origin,
  basePath: "/api/auth",
  secret: settings.BETTER_AUTH_SECRET,
  ...(database ? { database } : {}),
  trustedOrigins: [origin, ...parseTrustedIdpOrigins(settings.SSO_TRUSTED_IDP_ORIGINS)],
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
  },
  databaseHooks: {
    user: {
      create: {
        after: async (user) => {
          await createPersonalOrganization(user);
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          const membership = await getDatabase().prepare(
            "SELECT organizationId FROM member WHERE userId = ?1 ORDER BY createdAt LIMIT 1",
          )
            .bind(session.userId)
            .first<{ organizationId: string }>();
          return membership
            ? { data: { ...session, activeOrganizationId: membership.organizationId } }
            : undefined;
        },
      },
    },
  },
  plugins: [
    organizationPlugin,
    jwt({ disableSettingJwtHeader: true }),
    sso({
      // Only a company admin may register an identity provider, whatever
      // endpoint they call. Better Auth checks the same role again against
      // the company the provider is linked to.
      providersLimit: async (user) =>
        database && (await isCompanyAdmin(database, user.id)) ? 10 : 0,
      // Staff who arrive through their company's identity provider join that
      // company as members. Our own role checks still run on every request.
      organizationProvisioning: { defaultRole: "member" },
      // Left off on purpose: Better Auth then refuses to link an SSO identity
      // to an existing account by email, because a provider can assert any
      // address. A company proves it owns a domain with a DNS TXT record to
      // turn this on and link its staff to their existing accounts.
      domainVerification: { enabled: false },
    }),
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource,
      // Public MCP clients use bearer refresh tokens. Do not allow a rotated
      // token to be replayed during the plugin's default overlap window.
      refreshTokenReuseInterval: 0,
      scopes: ["openid", "profile", "email", "offline_access", "mcp:tools", "stockroom:read", "stockroom:write", "stockroom:admin"],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultScopes: ["openid", "profile", "email", "offline_access", "mcp:tools", "stockroom:read", "stockroom:write", "stockroom:admin"],
      postLogin: {
        page: "/select-company",
        shouldRedirect: async ({ session, isContinuation }) => {
          const organizations = await getDatabase().prepare(
            "SELECT organizationId FROM member WHERE userId = ?1",
          )
            .bind(session.userId)
            .all<{ organizationId: string }>();
          const activeId = session.activeOrganizationId;
          const rows = organizations.results ?? [];
          const activeIsMember = rows.some((item) => item.organizationId === activeId);
          return !activeIsMember || (!isContinuation && rows.length > 1);
        },
        consentReferenceId: async ({ user, session }) => {
          const organizationId = session.activeOrganizationId;
          if (typeof organizationId !== "string") {
            throw new APIError("FORBIDDEN", { message: "Choose a company before continuing." });
          }
          const membership = await findMembership(user.id, organizationId);
          if (!membership) {
            throw new APIError("FORBIDDEN", { message: "You are no longer a member of this company." });
          }
          return organizationId;
        },
      },
      customAccessTokenClaims: async ({ user, referenceId }) => {
        if (!user || !referenceId || !(await findMembership(user.id, referenceId))) {
          throw new APIError("FORBIDDEN", { message: "Company membership is required." });
        }
        return { org_id: referenceId };
      },
    }),
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
  disabledPaths: ["/token"],
  });

  createPersonalOrganization = async (user) => {
    await auth.api.createOrganization({
      body: {
        name: user.name + "'s company",
        slug: "personal-" + user.id,
        userId: user.id,
      },
    });
  };

  return {
    auth,
    issuer,
    resource,
    getOrganizationAdapter: async () => getOrgAdapter(
      await auth.$context as unknown as Parameters<typeof getOrgAdapter>[0],
      organizationOptions,
    ),
  };
}
