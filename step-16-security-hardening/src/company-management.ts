import type { TenantContext } from "./tenant";

type OrganizationSummary = { id: string; name: string };
type MemberRecord = { id: string; organizationId: string; userId: string; role: string };
type InvitationRecord = { id: string; email: string; role: string; expiresAt: Date };

export interface OrganizationManagementAdapter {
  listOrganizations(userId: string): Promise<OrganizationSummary[]>;
  findMemberByEmail(input: { email: string; organizationId: string }): Promise<MemberRecord | null>;
  findPendingInvitation(input: { email: string; organizationId: string }): Promise<InvitationRecord[]>;
  createInvitation(input: {
    invitation: { email: string; role: "member"; organizationId: string; teamIds: string[] };
    user: { id: string; email: string; name: string };
  }): Promise<InvitationRecord>;
  findMemberById(memberId: string): Promise<MemberRecord | null>;
  listMembers(input: { organizationId: string; limit: number }): Promise<{ members: MemberRecord[]; total: number }>;
  deleteMember(input: { memberId: string; organizationId: string; userId: string }): Promise<void>;
}

export class TenantToolError extends Error {
  constructor(message: string, readonly statusCode: 403 | 404 = 403) {
    super(message);
    this.name = "TenantToolError";
  }
}

export function requireCompanyAdmin(tenant: TenantContext): void {
  if (tenant.role !== "admin") throw new TenantToolError("Forbidden (403): only a company admin may perform this action.");
}

export async function listMyCompanies(adapter: OrganizationManagementAdapter, tenant: TenantContext) {
  const organizations = await adapter.listOrganizations(tenant.userId);
  return {
    companies: organizations.map(({ id, name }) => ({ id, name, isCurrent: id === tenant.orgId })),
    message: "A connection token is tied to its selected company. Reconnect to the server and choose another company to work there.",
  };
}

export async function inviteCompanyMember(
  adapter: OrganizationManagementAdapter,
  tenant: TenantContext,
  inviter: { id: string; email: string; name: string },
  emailInput: string,
): Promise<InvitationRecord> {
  requireCompanyAdmin(tenant);
  const email = emailInput.trim().toLowerCase();
  if (await adapter.findMemberByEmail({ email, organizationId: tenant.orgId })) {
    throw new TenantToolError("A member with that email is already in this company.", 404);
  }
  if ((await adapter.findPendingInvitation({ email, organizationId: tenant.orgId })).length > 0) {
    throw new TenantToolError("A pending invitation already exists for that email.");
  }
  return adapter.createInvitation({
    invitation: { email, role: "member", organizationId: tenant.orgId, teamIds: [] },
    user: inviter,
  });
}

export async function removeCompanyMember(
  adapter: OrganizationManagementAdapter,
  tenant: TenantContext,
  emailInput: string,
): Promise<{ email: string }> {
  requireCompanyAdmin(tenant);
  const email = emailInput.trim().toLowerCase();
  const member = await adapter.findMemberByEmail({ email, organizationId: tenant.orgId });
  if (!member || member.organizationId !== tenant.orgId) {
    throw new TenantToolError("Member not found in this company.", 404);
  }

  if (member.role.split(",").includes("admin")) {
    const { members } = await adapter.listMembers({ organizationId: tenant.orgId, limit: 500 });
    if (members.filter((item) => item.role.split(",").includes("admin")).length <= 1) {
      throw new TenantToolError("The company must keep at least one admin.");
    }
  }

  await adapter.deleteMember({ memberId: member.id, organizationId: tenant.orgId, userId: member.userId });
  return { email };
}
