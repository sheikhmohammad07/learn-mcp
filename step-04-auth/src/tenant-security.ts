import { z } from "zod";

export type TenantContext = { userId: string; orgId: string; role: string };

export const noteSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1).max(120),
  content: z.string().min(1).max(10_000),
  tag: z.string().min(1).max(40).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type Note = z.infer<typeof noteSchema>;
export type NoteLookup =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "found"; note: Note };

export const notePrefix = (tenant: TenantContext): string =>
  "org:" + tenant.orgId + ":user:" + tenant.userId + ":note:";

export const noteKey = (tenant: TenantContext, id: string): string => notePrefix(tenant) + id;

export async function lookupNote(
  notes: Pick<KVNamespace, "get">,
  tenant: TenantContext,
  id: string,
): Promise<NoteLookup> {
  const stored = await notes.get(noteKey(tenant, id));
  if (stored === null) return { kind: "missing" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return { kind: "invalid" };
  }

  const result = noteSchema.safeParse(parsed);
  return result.success ? { kind: "found", note: result.data } : { kind: "invalid" };
}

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
