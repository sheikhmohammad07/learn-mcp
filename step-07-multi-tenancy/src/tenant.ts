export type TenantTier = "shared" | "enterprise";

export type TenantContext = {
  readonly orgId: string;
  readonly userId: string;
  readonly role: string;
  readonly tier: TenantTier;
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
    `SELECT member.role AS role, tenant_directory.tier AS tier
       FROM member
       INNER JOIN tenant_directory ON tenant_directory.organizationId = member.organizationId
      WHERE member.userId = ?1 AND member.organizationId = ?2
      LIMIT 1`,
  )
    .bind(userId, orgId)
    .first<TenantDirectoryRow>();

  if (!row || typeof row.role !== "string" || !isTenantTier(row.tier)) return null;
  return Object.freeze({ orgId, userId, role: row.role, tier: row.tier });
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
