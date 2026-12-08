import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";

export type AuthSettings = {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  AUTH_DB?: D1Database;
};

const trustedCimdHosts = new Set(["claude.ai", "chatgpt.com"]);

async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:" || !trustedCimdHosts.has(url.hostname)) {
    return new Response("Client metadata host is not approved.", { status: 403 });
  }

  // Limit CIMD retrieval to the two supported first-party clients. Redirects
  // stay disabled so those trusted origins cannot redirect metadata fetches.
  return fetch(url, { ...init, redirect: "error" });
}

export async function lookupMembership(database: D1Database, userId: string, organizationId: string) {
  return database.prepare(
    "SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2 LIMIT 1",
  )
    .bind(userId, organizationId)
    .first<{ role: string }>();
}

export function createAuth(settings: AuthSettings) {
  const origin = new URL(settings.BETTER_AUTH_URL).origin;
  // Better Auth publishes the origin as the OAuth issuer; its endpoints live
  // below basePath, but JWT `iss` and discovery metadata use the origin.
  const issuer = origin;
  const resource = new URL("/mcp", origin).toString();
  const database = settings.AUTH_DB;
  const getDatabase = (): D1Database => {
    if (!database) throw new Error("D1 is required when Better Auth handles a request.");
    return database;
  };
  const findMembership = (userId: string, organizationId: string) =>
    lookupMembership(getDatabase(), userId, organizationId);
  let createPersonalOrganization: (user: { id: string; name: string }) => Promise<void> = async () => {};

  const auth = betterAuth({
  appName: "Stockroom",
  baseURL: issuer,
  basePath: "/api/auth",
  secret: settings.BETTER_AUTH_SECRET,
  ...(database ? { database } : {}),
  trustedOrigins: [origin],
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
    organization({ creatorRole: "admin" }),
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource,
      scopes: ["openid", "profile", "email", "offline_access", "mcp:tools"],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultScopes: ["openid", "profile", "email", "offline_access", "mcp:tools"],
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

  return { auth, issuer, resource };
}
