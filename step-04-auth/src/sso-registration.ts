import { z } from "zod";

// A bare email domain, the form Better Auth stores on a provider.
const domainSchema = z
  .string()
  .trim()
  .min(3, "Enter a bare email domain such as acme.com.")
  .max(254, "That email domain is too long.")
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i,
    "Enter a bare email domain such as acme.com.",
  )
  .transform((value) => value.toLowerCase());

const providerIdSchema = z
  .string()
  .trim()
  .min(1, "Give the provider a short ID.")
  .max(64, "The provider ID cannot be longer than 64 characters.")
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, "Use letters, digits, dot, dash or underscore for the provider ID.");

const oidcRegistration = z
  .object({
    type: z.literal("oidc"),
    providerId: providerIdSchema,
    domain: domainSchema,
    issuer: z.url("Enter the identity provider's issuer URL.").max(500),
    clientId: z.string().min(1, "Enter the client ID the identity provider issued.").max(200),
    clientSecret: z.string().min(1, "Enter the client secret the identity provider issued.").max(1_000),
  })
  .strict();

const samlRegistration = z
  .object({
    type: z.literal("saml"),
    providerId: providerIdSchema,
    domain: domainSchema,
    idpEntityId: z.url("Enter the identity provider's entity ID.").max(500),
    entryPoint: z.url("Enter the identity provider's single sign-on URL.").max(500),
    cert: z
      .string()
      .min(64, "Paste the identity provider's signing certificate.")
      .max(8_000, "That signing certificate is too long."),
  })
  .strict();

export const ssoRegistrationSchema = z.discriminatedUnion("type", [oidcRegistration, samlRegistration]);

export type SSORegistrationInput = z.infer<typeof ssoRegistrationSchema>;

// The shape Better Auth's registerSSOProvider endpoint takes. The SAML issuer
// is our own service-provider entity ID, not something the caller sends.
export type SSOProviderRegistration =
  | {
      providerId: string;
      domain: string;
      organizationId: string;
      issuer: string;
      oidcConfig: { clientId: string; clientSecret: string };
    }
  | {
      providerId: string;
      domain: string;
      organizationId: string;
      issuer: string;
      samlConfig: {
        entryPoint: string;
        cert: string;
        idpMetadata: { entityID: string };
      };
    };

export type SSOCompany = { organizationId: string; organizationName: string; role: string };

export type SSORegistrationDeps = {
  database: D1Database;
  // Our SAML service-provider entity ID, so no caller can choose it.
  spEntityId: string;
  getSession: (
    headers: Headers,
  ) => Promise<{ user: { id: string }; session: { activeOrganizationId?: string | null } } | null>;
  registerProvider: (input: {
    body: SSOProviderRegistration;
    headers: Headers;
  }) => Promise<{ redirectURI?: string; domainVerificationToken?: string }>;
};

export type SSOOutcome = { status: number; body: Record<string, unknown> };

type CompanyResolution = { ok: true; company: SSOCompany } | { ok: false; outcome: SSOOutcome };

// The company comes from the signed-in session, never from the request body:
// a client that sends its own organizationId is ignored below.
async function resolveCompany(deps: SSORegistrationDeps, headers: Headers): Promise<CompanyResolution> {
  const session = await deps.getSession(headers);
  if (!session) {
    return {
      ok: false,
      outcome: { status: 401, body: { message: "Sign in first, then open this page again." } },
    };
  }

  const organizationId = session.session.activeOrganizationId;
  if (!organizationId) {
    return {
      ok: false,
      outcome: {
        status: 403,
        body: { message: "Choose a company first, then open this page again." },
      },
    };
  }

  const membership = await deps.database
    .prepare(
      "SELECT m.role AS role, o.name AS name FROM member AS m JOIN organization AS o ON o.id = m.organizationId WHERE m.userId = ?1 AND m.organizationId = ?2 LIMIT 1",
    )
    .bind(session.user.id, organizationId)
    .first<{ role: string; name: string }>();

  if (!membership) {
    return {
      ok: false,
      outcome: { status: 403, body: { message: "You are not a member of this company." } },
    };
  }
  if (membership.role !== "admin" && membership.role !== "owner") {
    return {
      ok: false,
      outcome: {
        status: 403,
        body: { message: "Only a company admin may register an identity provider." },
      },
    };
  }

  return {
    ok: true,
    company: {
      organizationId,
      organizationName: membership.name,
      role: membership.role,
    },
  };
}

// Better Auth checks the Origin of requests that reach auth.handler; this
// endpoint is ours, so it checks itself. A browser always sends Origin on a
// POST, and anything else is refused.
function comesFromThisServer(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function registrationError(error: unknown): SSOOutcome {
  const status =
    typeof (error as { status?: unknown } | null)?.status === "number"
      ? (error as { status: number }).status
      : 500;
  const message =
    status < 500 ? (error as { body?: { message?: string } })?.body?.message : undefined;
  return {
    status,
    body: { message: message ?? "The identity provider could not be registered." },
  };
}

export function buildRegistrationBody(
  input: SSORegistrationInput,
  organizationId: string,
  spEntityId: string,
): SSOProviderRegistration {
  const base = { providerId: input.providerId, domain: input.domain, organizationId };
  return input.type === "oidc"
    ? {
        ...base,
        issuer: input.issuer,
        oidcConfig: { clientId: input.clientId, clientSecret: input.clientSecret },
      }
    : {
        ...base,
        issuer: spEntityId,
        samlConfig: {
          entryPoint: input.entryPoint,
          cert: input.cert,
          idpMetadata: { entityID: input.idpEntityId },
        },
      };
}

export async function companySSOSummary(
  deps: SSORegistrationDeps,
  request: Request,
): Promise<SSOOutcome> {
  const resolution = await resolveCompany(deps, request.headers);
  if (!resolution.ok) return resolution.outcome;
  return { status: 200, body: { ...resolution.company } };
}

export async function registerCompanySSOProvider(
  deps: SSORegistrationDeps,
  request: Request,
): Promise<SSOOutcome> {
  if (!comesFromThisServer(request)) {
    return {
      status: 403,
      body: { message: "This request did not come from Stockroom's own pages." },
    };
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return { status: 400, body: { message: "Send the identity provider's details as JSON." } };
  }

  const parsed = ssoRegistrationSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      status: 400,
      body: { message: parsed.error.issues[0]?.message ?? "Those provider details are not valid." },
    };
  }

  const resolution = await resolveCompany(deps, request.headers);
  if (!resolution.ok) return resolution.outcome;

  const body = buildRegistrationBody(parsed.data, resolution.company.organizationId, deps.spEntityId);
  try {
    const result = await deps.registerProvider({ body, headers: request.headers });
    return {
      status: 200,
      body: {
        message:
          parsed.data.type === "oidc"
            ? "Identity provider registered. Add the callback URL below at your identity provider."
            : "Identity provider registered. Add the service-provider details below at your identity provider.",
        ...(parsed.data.type === "saml" ? { spEntityId: deps.spEntityId } : {}),
        ...result,
      },
    };
  } catch (error) {
    return registrationError(error);
  }
}

const toResponse = (outcome: SSOOutcome): Response =>
  Response.json(outcome.body, { status: outcome.status });

export const companySSOSummaryResponse = (deps: SSORegistrationDeps, request: Request): Promise<Response> =>
  companySSOSummary(deps, request).then(toResponse);

export const registerSSOProviderResponse = (
  deps: SSORegistrationDeps,
  request: Request,
): Promise<Response> => registerCompanySSOProvider(deps, request).then(toResponse);
