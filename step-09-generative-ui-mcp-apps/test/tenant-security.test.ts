import { describe, expect, it } from "vitest";
import { listCompanyMembers, type TenantContext } from "../src/tenant-security";

const admin: TenantContext = { userId: "user-owner", orgId: "company-a", role: "admin", tier: "shared", databaseBindingName: null };
const member: TenantContext = { userId: "user-member", orgId: "company-a", role: "member", tier: "shared", databaseBindingName: null };

describe("company member authorization", () => {
  it("returns a clear forbidden result for members without querying D1", async () => {
    let queried = false;
    const database = {
      prepare() {
        queried = true;
        throw new Error("A member request must not query the member list.");
      },
    } as unknown as D1Database;

    const result = await listCompanyMembers(database, member, 50);

    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "Forbidden: only a company admin may list company members." }],
    });
    expect(queried).toBe(false);
  });

  it("scopes the admin query to the selected company", async () => {
    let boundValues: unknown[] = [];
    const database = {
      prepare() {
        return {
          bind(...values: unknown[]) {
            boundValues = values;
            return { async all() { return { results: [] }; } };
          },
        };
      },
    } as unknown as D1Database;

    const result = await listCompanyMembers(database, admin, 25);

    expect(result).toEqual({ isError: false, members: [] });
    expect(boundValues).toEqual(["company-a", 25]);
  });
});
