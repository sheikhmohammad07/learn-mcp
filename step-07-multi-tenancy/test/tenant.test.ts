import { describe, expect, it } from "vitest";
import {
  createTenantEnvelope,
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../src/tenant";
import { listCompanyMembers } from "../src/tenant-security";

const claims = { sub: "user-a", org_id: "company-a" };
const context: TenantContext = { orgId: "company-a", userId: "user-a", role: "admin", tier: "shared", databaseBindingName: null };

function membershipDatabase(read: () => { role: string; tier: string; databaseBindingName: string | null } | null) {
  const calls: unknown[][] = [];
  const database = {
    prepare(query: string) {
      expect(query).toContain("INNER JOIN tenants");
      return {
        bind(...values: unknown[]) {
          calls.push(values);
          return { first: async () => read() };
        },
      };
    },
  } as unknown as D1Database;
  return { database, calls };
}

describe("request-scoped tenant context", () => {
  it("uses the token company and current membership role and tier", async () => {
    const { database, calls } = membershipDatabase(() => ({ role: "admin", tier: "enterprise", databaseBindingName: "HYPERDRIVE_ENTERPRISE" }));

    await expect(resolveTenantContext(database, { ...claims, company: "company-b" })).resolves.toEqual({
      orgId: "company-a",
      userId: "user-a",
      role: "admin",
      tier: "enterprise",
      databaseBindingName: "HYPERDRIVE_ENTERPRISE",
    });
    expect(calls).toEqual([["user-a", "company-a"]]);
  });

  it("rejects a removed member's still-valid token on every request", async () => {
    let currentMembership: { role: string; tier: string; databaseBindingName: string | null } | null = { role: "admin", tier: "shared", databaseBindingName: null };
    const { database } = membershipDatabase(() => currentMembership);

    await expect(resolveTenantContext(database, claims)).resolves.toMatchObject({ role: "admin" });
    currentMembership = null;
    await expect(resolveTenantContext(database, claims)).resolves.toBeNull();
  });

  it("reads a demoted role from D1 instead of retaining the token's old role", async () => {
    let currentMembership = { role: "admin", tier: "shared", databaseBindingName: null as string | null };
    const { database } = membershipDatabase(() => currentMembership);

    const before = await resolveTenantContext(database, claims);
    currentMembership = { role: "member", tier: "shared", databaseBindingName: null };
    const after = await resolveTenantContext(database, claims);

    expect(before?.role).toBe("admin");
    expect(after?.role).toBe("member");

    let memberListWasQueried = false;
    const membersDatabase = {
      prepare() {
        memberListWasQueried = true;
        throw new Error("A demoted member must not read company membership data.");
      },
    } as unknown as D1Database;
    await expect(listCompanyMembers(membersDatabase, after!, 50)).resolves.toMatchObject({ isError: true });
    expect(memberListWasQueried).toBe(false);
  });

  it("fails closed for missing claims, membership, or an invalid tier", async () => {
    const { database } = membershipDatabase(() => ({ role: "admin", tier: "unknown", databaseBindingName: null }));

    await expect(resolveTenantContext(database, { sub: "user-a" })).resolves.toBeNull();
    await expect(resolveTenantContext(database, claims)).resolves.toBeNull();
  });
});

describe("tenant-scoped names and envelopes", () => {
  it("builds a KV key from the company context", () => {
    expect(tenantKey(context, "settings", "currency")).toBe("org:company-a:settings:currency");
    expect(tenantKey(context)).toBe("org:company-a");
  });

  it("rejects ambiguous KV key components", () => {
    expect(() => tenantKey(context, "settings:company-b")).toThrow("cannot contain colons");
    expect(() => tenantKey(context, " ")).toThrow("non-empty");
  });

  it("names a user Durable Object with both tenant and user identity", () => {
    expect(tenantObjectName(context)).toBe("org:company-a:user:user-a");
  });

  it("creates a background envelope from verified context and a request ID", () => {
    expect(createTenantEnvelope(context, "request-123")).toEqual({
      orgId: "company-a",
      userId: "user-a",
      requestId: "request-123",
    });
    expect(() => createTenantEnvelope(context, " ")).toThrow("request ID is required");
  });
});
