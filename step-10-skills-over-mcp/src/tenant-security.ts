import type { TenantContext } from "./tenant";

export type { TenantContext } from "./tenant";

type MemberRow = { userId: string; name: string; email: string; role: string };
type MemberListResult =
  | { isError: true; content: [{ type: "text"; text: string }] }
  | { isError: false; members: MemberRow[] };

export async function listCompanyMembers(
  database: D1Database,
  tenant: TenantContext,
  limit: number,
): Promise<MemberListResult> {
  if (tenant.role !== "admin") {
    return {
      isError: true,
      content: [{ type: "text", text: "Forbidden: only a company admin may list company members." }],
    };
  }

  const result = await database.prepare(
    'SELECT u.id AS userId, u.name AS name, u.email AS email, m.role AS role FROM member AS m JOIN "user" AS u ON u.id = m.userId WHERE m.organizationId = ?1 ORDER BY u.name LIMIT ?2',
  )
    .bind(tenant.orgId, limit)
    .all<MemberRow>();

  return { isError: false, members: result.results ?? [] };
}
