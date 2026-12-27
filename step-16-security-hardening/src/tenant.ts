export type TenantTier = "shared" | "enterprise";

export type TenantContext = {
  readonly orgId: string;
  readonly userId: string;
  readonly role: string;
  readonly tier: TenantTier;
  readonly databaseBindingName: string | null;
};

export type TenantEnvelope = {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
};

type VerifiedTokenClaims = {
  sub?: unknown;
  org_id?: unknown;
};

type TenantDirectoryRow = {
  role: string;
  tier: string;
  databaseBindingName: string | null;
};

function isTenantTier(value: string): value is TenantTier {
  return value === "shared" || value === "enterprise";
}

/** Resolve the company only from verified token claims and live D1 records. */
export async function resolveTenantContext(
  database: D1Database,
  claims: VerifiedTokenClaims,
): Promise<TenantContext | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || !userId || typeof orgId !== "string" || !orgId) return null;

  const row = await database.prepare(
    `SELECT member.role AS role, tenants.tier AS tier,
            tenants.database_binding_name AS databaseBindingName
       FROM member
       INNER JOIN tenants ON tenants.org_id = member.organizationId
      WHERE member.userId = ?1 AND member.organizationId = ?2
      LIMIT 1`,
  )
    .bind(userId, orgId)
    .first<TenantDirectoryRow>();

  if (!row || typeof row.role !== "string" || !isTenantTier(row.tier)) return null;
  if (row.tier === "shared" && row.databaseBindingName !== null) return null;
  if (row.tier === "enterprise" && !isValidBindingName(row.databaseBindingName)) return null;
  return Object.freeze({ orgId, userId, role: row.role, tier: row.tier, databaseBindingName: row.databaseBindingName });
}

function isValidBindingName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]*$/.test(value);
}

export type TenantRoute = {
  readonly orgId: string;
  readonly tier: TenantTier;
  readonly databaseBindingName: string | null;
};

type TenantRouteRow = {
  tier: string;
  databaseBindingName: string | null;
};

/**
 * Resolve where a company's business data lives from the D1 tenant directory.
 * This checks only the tenant route, never membership: background work uses it
 * after its own live membership and role check, or to record a refusal.
 */
export async function resolveTenantRoute(
  database: D1Database,
  orgId: string,
): Promise<TenantRoute | null> {
  if (typeof orgId !== "string" || !orgId) return null;
  const row = await database.prepare(
    `SELECT tier, database_binding_name AS databaseBindingName
       FROM tenants
      WHERE org_id = ?1
      LIMIT 1`,
  )
    .bind(orgId)
    .first<TenantRouteRow>();
  if (!row || typeof row.tier !== "string" || !isTenantTier(row.tier)) return null;
  if (row.tier === "shared" && row.databaseBindingName !== null) return null;
  if (row.tier === "enterprise" && !isValidBindingName(row.databaseBindingName)) return null;
  return Object.freeze({ orgId, tier: row.tier, databaseBindingName: row.databaseBindingName });
}

/** Read a user's current role in a company from the auth database, or null if they are not a member. */
export async function lookupMemberRole(
  database: D1Database,
  userId: string,
  orgId: string,
): Promise<string | null> {
  if (typeof userId !== "string" || !userId || typeof orgId !== "string" || !orgId) return null;
  const row = await database.prepare(
    "SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2 LIMIT 1",
  )
    .bind(userId, orgId)
    .first<{ role: unknown }>();
  return row && typeof row.role === "string" ? row.role : null;
}

/** Build a company-scoped Workers KV key from verified request context. */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.some((part) => !part.trim() || part.includes(":"))) {
    throw new Error("Tenant key parts must be non-empty and cannot contain colons.");
  }
  return [`org`, ctx.orgId, ...parts].join(":");
}

/** Name a per-user Durable Object using only verified tenant and user IDs. */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/** Carry verified identity into a later queue, Workflow, Task, or Event. */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId: string,
): TenantEnvelope {
  if (!requestId.trim()) throw new Error("A request ID is required for a tenant envelope.");
  return Object.freeze({ orgId: ctx.orgId, userId: ctx.userId, requestId });
}
