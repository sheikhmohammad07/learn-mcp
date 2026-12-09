import { describe, expect, it } from "vitest";
import { signInPage, ssoPage } from "../src/auth-pages";
import {
  companySSOSummaryResponse,
  registerSSOProviderResponse,
  type SSOProviderRegistration,
  type SSORegistrationDeps,
} from "../src/sso-registration";

const ORIGIN = "http://localhost";
const SP_ENTITY_ID = "http://localhost/api/auth/sso/saml2/sp";

type Membership = { userId: string; role: string; name: string } | null;

function fakeDatabase(memberships: Membership[]) {
  return {
    prepare() {
      return {
        bind(userId: string) {
          return {
            async first() {
              return memberships.find((row) => row?.userId === userId) ?? null;
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

function makeDeps(overrides: Partial<SSORegistrationDeps> = {}): SSORegistrationDeps & {
  registered: Array<{ body: SSOProviderRegistration }>;
} {
  const registered: Array<{ body: SSOProviderRegistration }> = [];
  const deps: SSORegistrationDeps = {
    database: fakeDatabase([{ userId: "user-admin", role: "owner", name: "Acme Ltd" }]),
    spEntityId: SP_ENTITY_ID,
    getSession: async () => ({
      user: { id: "user-admin" },
      session: { activeOrganizationId: "org-from-session" },
    }),
    registerProvider: async ({ body }) => {
      registered.push({ body });
      return { redirectURI: "https://idp.example.com/oauth/callback" };
    },
    ...overrides,
  };
  return Object.assign(deps, { registered });
}

function post(body: unknown, origin = ORIGIN): Request {
  return new Request(ORIGIN + "/sso/register", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(body),
  });
}

const oidcBody = {
  type: "oidc",
  providerId: "acme-okta",
  domain: "acme.com",
  issuer: "https://acme.okta.com",
  clientId: "client-123",
  clientSecret: "secret-456",
};

describe("registering a company identity provider", () => {
  it("refuses a request with no signed-in session", async () => {
    const deps = makeDeps({ getSession: async () => null });
    const response = await registerSSOProviderResponse(deps, post(oidcBody));

    expect(response.status).toBe(401);
    expect(deps.registered).toHaveLength(0);
  });

  it("refuses a signed-in user who belongs to no company", async () => {
    const deps = makeDeps({
      getSession: async () => ({ user: { id: "user-admin" }, session: { activeOrganizationId: null } }),
    });
    const response = await registerSSOProviderResponse(deps, post(oidcBody));

    expect(response.status).toBe(403);
    expect(deps.registered).toHaveLength(0);
  });

  it("refuses a member of the company, not only non-members", async () => {
    const deps = makeDeps({
      database: fakeDatabase([{ userId: "user-admin", role: "member", name: "Acme Ltd" }]),
    });
    const response = await registerSSOProviderResponse(deps, post(oidcBody));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      message: "Only a company admin may register an identity provider.",
    });
    expect(deps.registered).toHaveLength(0);
  });

  it("refuses a request whose Origin is not this server", async () => {
    const deps = makeDeps();
    const response = await registerSSOProviderResponse(deps, post(oidcBody, "https://attacker.example"));

    expect(response.status).toBe(403);
    expect(deps.registered).toHaveLength(0);
  });

  it("rejects a body that leaves out required fields", async () => {
    const deps = makeDeps();
    const response = await registerSSOProviderResponse(
      deps,
      post({ ...oidcBody, clientSecret: undefined }),
    );

    expect(response.status).toBe(400);
    expect(deps.registered).toHaveLength(0);
  });

  it("rejects unknown fields instead of passing them to the provider row", async () => {
    const deps = makeDeps();
    const response = await registerSSOProviderResponse(
      deps,
      post({ ...oidcBody, organizationId: "org-somewhere-else" }),
    );

    expect(response.status).toBe(400);
    expect(deps.registered).toHaveLength(0);
  });

  it("takes the company from the session, never from the request body", async () => {
    const deps = makeDeps();
    const response = await registerSSOProviderResponse(deps, post(oidcBody));

    expect(response.status).toBe(200);
    expect(deps.registered).toHaveLength(1);
    expect(deps.registered[0]?.body).toMatchObject({
      providerId: "acme-okta",
      domain: "acme.com",
      organizationId: "org-from-session",
      issuer: "https://acme.okta.com",
      oidcConfig: { clientId: "client-123", clientSecret: "secret-456" },
    });
    expect(await response.json()).toMatchObject({
      redirectURI: "https://idp.example.com/oauth/callback",
    });
  });

  it("sets the SAML issuer to our own service-provider entity ID", async () => {
    const deps = makeDeps();
    const response = await registerSSOProviderResponse(
      deps,
      post({
        type: "saml",
        providerId: "acme-onelogin",
        domain: "acme.com",
        idpEntityId: "https://idp.example.com/saml/metadata",
        entryPoint: "https://idp.example.com/saml/sso",
        cert: "-----BEGIN CERTIFICATE-----\n" + "a".repeat(80) + "\n-----END CERTIFICATE-----",
      }),
    );

    expect(response.status).toBe(200);
    const body = deps.registered[0]?.body as Extract<SSOProviderRegistration, { samlConfig: unknown }>;
    expect(body.issuer).toBe(SP_ENTITY_ID);
    expect(body.samlConfig.idpMetadata).toEqual({ entityID: "https://idp.example.com/saml/metadata" });
    expect(body.samlConfig.entryPoint).toBe("https://idp.example.com/saml/sso");
    expect(await response.json()).toMatchObject({ spEntityId: SP_ENTITY_ID });
  });
});

describe("reading the company's sign-in settings", () => {
  it("names the company and role only for a signed-in admin", async () => {
    const deps = makeDeps();
    const allowed = await companySSOSummaryResponse(deps, new Request(ORIGIN + "/sso/company"));

    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({
      organizationId: "org-from-session",
      organizationName: "Acme Ltd",
      role: "owner",
    });

    const denied = await companySSOSummaryResponse(
      makeDeps({ getSession: async () => null }),
      new Request(ORIGIN + "/sso/company"),
    );
    expect(denied.status).toBe(401);
  });
});

describe("the sign-in and provider pages", () => {
  it("offers company sign-in on the sign-in page", async () => {
    const html = await signInPage().text();

    expect(html).toContain('id="sso"');
    expect(html).toContain("/api/auth/sign-in/sso");
    expect(html).toContain("Continue with your company");
  });

  it("serves the provider registration page with both protocols", async () => {
    const response = ssoPage();
    const html = await response.text();

    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(html).toContain('id="provider"');
    expect(html).toContain('value="oidc"');
    expect(html).toContain('value="saml"');
    expect(html).toContain("/sso/register");
  });
});
