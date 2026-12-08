import { describe, expect, it } from "vitest";
import { listCompanyMembers, lookupNote, noteKey, type TenantContext } from "../src/tenant-security";

const admin: TenantContext = { userId: "user-owner", orgId: "company-a", role: "admin" };
const member: TenantContext = { userId: "user-member", orgId: "company-a", role: "member" };

describe("tenant-scoped notes", () => {
  it("does not let another user in the same company read a note", async () => {
    const id = "981e9be3-3c6a-4aa8-b263-ae6c8054a2f8";
    const note = {
      id,
      title: "Private renewal note",
      content: "Follow up with the account owner.",
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };
    const values = new Map([[noteKey(admin, id), JSON.stringify(note)]]);
    const kv = {
      async get(key: string) {
        return values.get(key) ?? null;
      },
    } as Pick<KVNamespace, "get">;

    expect(noteKey(admin, id)).toBe(`org:company-a:user:user-owner:note:${id}`);
    expect((await lookupNote(kv, admin, id)).kind).toBe("found");
    expect(await lookupNote(kv, member, id)).toEqual({ kind: "missing" });
  });
});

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
