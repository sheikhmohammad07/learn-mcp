import { describe, expect, it } from "vitest";
import {
  inviteCompanyMember,
  listMyCompanies,
  removeCompanyMember,
  TenantToolError,
  type OrganizationManagementAdapter,
} from "../src/company-management";
import { resolveTenantContext, type TenantContext } from "../src/tenant";

const admin: TenantContext = { orgId: "company-a", userId: "admin-a", role: "admin", tier: "shared", databaseBindingName: null };
const member: TenantContext = { ...admin, userId: "member-a", role: "member" };

function fakeAdapter(overrides: Partial<OrganizationManagementAdapter> = {}) {
  const calls: Array<{ method: string; value?: unknown }> = [];
  const adapter: OrganizationManagementAdapter = {
    listOrganizations: async (userId) => { calls.push({ method: "listOrganizations", value: userId }); return [{ id: "company-a", name: "A" }, { id: "company-b", name: "B" }]; },
    findMemberByEmail: async (input) => { calls.push({ method: "findMemberByEmail", value: input }); return { id: "membership-b", organizationId: "company-a", userId: "target", role: "member" }; },
    findPendingInvitation: async (input) => { calls.push({ method: "findPendingInvitation", value: input }); return []; },
    createInvitation: async (input) => { calls.push({ method: "createInvitation", value: input }); return { id: "invite-1", email: input.invitation.email, role: "member", expiresAt: new Date("2026-12-20T00:00:00Z") }; },
    findMemberById: async () => null,
    listMembers: async (input) => { calls.push({ method: "listMembers", value: input }); return { members: [], total: 0 }; },
    deleteMember: async (input) => { calls.push({ method: "deleteMember", value: input }); },
    ...overrides,
  };
  return { adapter, calls };
}

describe("tenant scoped organization tools", () => {
  it("lists memberships and tells users to reconnect instead of switching token company", async () => {
    const { adapter } = fakeAdapter();
    const result = await listMyCompanies(adapter, admin);
    expect(result.companies).toEqual([{ id: "company-a", name: "A", isCurrent: true }, { id: "company-b", name: "B", isCurrent: false }]);
    expect(result.message).toMatch(/Reconnect/);
  });

  it("returns a 403 style error for member administration without touching the adapter", async () => {
    const { adapter, calls } = fakeAdapter();
    await expect(inviteCompanyMember(adapter, member, { id: "member-a", email: "a@example.com", name: "A" }, "b@example.com"))
      .rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining("Forbidden (403)") });
    await expect(removeCompanyMember(adapter, member, "b@example.com"))
      .rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining("Forbidden (403)") });
    expect(calls).toEqual([]);
  });

  it("creates member-only invitations scoped to the token's company", async () => {
    const { adapter, calls } = fakeAdapter({ findMemberByEmail: async () => null });
    await inviteCompanyMember(adapter, admin, { id: "admin-a", email: "admin@example.com", name: "Admin" }, "New@Example.com");
    expect(calls.find((call) => call.method === "createInvitation")?.value).toMatchObject({
      invitation: { email: "new@example.com", role: "member", organizationId: "company-a" },
      user: { id: "admin-a" },
    });
  });

  it("scopes removal lookup and delete to the token company", async () => {
    const { adapter, calls } = fakeAdapter();
    await removeCompanyMember(adapter, admin, "member@example.com");
    expect(calls.find((call) => call.method === "findMemberByEmail")?.value).toEqual({ email: "member@example.com", organizationId: "company-a" });
    expect(calls.find((call) => call.method === "deleteMember")?.value).toEqual({ memberId: "membership-b", organizationId: "company-a", userId: "target" });
  });

  it("refuses to remove the last admin", async () => {
    const { adapter } = fakeAdapter({
      findMemberByEmail: async () => ({ id: "membership-admin", organizationId: "company-a", userId: "target", role: "admin" }),
      listMembers: async () => ({ members: [{ id: "membership-admin", organizationId: "company-a", userId: "target", role: "admin" }], total: 1 }),
    });
    await expect(removeCompanyMember(adapter, admin, "admin@example.com"))
      .rejects.toBeInstanceOf(TenantToolError);
  });

  it("makes a removed member's existing token fail its next membership check", async () => {
    let isMember = true;
    const database = {
      prepare() {
        return { bind() { return { first: async () => isMember ? { role: "member", tier: "shared", databaseBindingName: null } : null }; } };
      },
    } as unknown as D1Database;
    const { adapter } = fakeAdapter({
      findMemberByEmail: async () => ({ id: "membership-b", organizationId: "company-a", userId: "member-a", role: "member" }),
      deleteMember: async () => { isMember = false; },
    });
    expect(await resolveTenantContext(database, { sub: "member-a", org_id: "company-a" })).not.toBeNull();
    await removeCompanyMember(adapter, admin, "member@example.com");
    await expect(resolveTenantContext(database, { sub: "member-a", org_id: "company-a" })).resolves.toBeNull();
  });
});
