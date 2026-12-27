import { describe, expect, it } from "vitest";
import type { Client } from "pg";
import { searchOrderOptions } from "../src/sales";

type SearchRow = { id: string; name: string; sku: string | null; list_price: string | null; sort_name: string };

function clientFor(pages: SearchRow[][]) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      return { rows: pages.shift() ?? [], rowCount: 0 };
    },
  } as unknown as Client;
  return { client, queries };
}

describe("searchOrderOptions", () => {
  it("searches customer names within the tenant and returns a query-bound cursor", async () => {
    const { client, queries } = clientFor([[
      { id: "4", name: "Acme North", sku: null, list_price: null, sort_name: "acme north" },
      { id: "7", name: "Acme South", sku: null, list_price: null, sort_name: "acme south" },
      { id: "8", name: "Acme West", sku: null, list_price: null, sort_name: "acme west" },
    ], [
      { id: "8", name: "Acme West", sku: null, list_price: null, sort_name: "acme west" },
    ]]);

    const first = await searchOrderOptions(client, "company-a", { kind: "customer", query: "Acme", pageSize: 2 });
    expect(first.matches.map((item) => item.id)).toEqual(["4", "7"]);
    expect(first.matches[0]).toMatchObject({ name: "Acme North", sku: null, listPrice: null });
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeTruthy();
    expect(queries[0]?.sql).toContain("org_id = $1");
    expect(queries[0]?.sql).toContain("FROM customers");
    expect(queries[0]?.values.slice(0, 2)).toEqual(["company-a", "Acme"]);

    const second = await searchOrderOptions(client, "company-a", {
      kind: "customer", query: "Acme", pageSize: 2, cursor: first.nextCursor ?? undefined,
    });
    expect(second.matches.map((item) => item.id)).toEqual(["8"]);
    expect(second.hasMore).toBe(false);
    expect(queries[1]?.sql).toContain("(lower(customer_name), customer_id)");
  });

  it("searches product names, SKUs, and IDs while returning current catalog prices", async () => {
    const { client, queries } = clientFor([[
      { id: "12", name: "Packing Tape", sku: "P-104", list_price: "4.25", sort_name: "packing tape" },
    ]]);
    const result = await searchOrderOptions(client, "company-a", { kind: "product", query: "P-104", pageSize: 20 });

    expect(result.matches).toEqual([{ id: "12", name: "Packing Tape", sku: "P-104", listPrice: "4.25" }]);
    expect(queries[0]?.sql).toContain("FROM products");
    expect(queries[0]?.sql).toContain("product_sku");
    expect(queries[0]?.sql).toContain("org_id = $1");
  });

  it("rejects a cursor from another kind or query", async () => {
    const { client } = clientFor([[
      { id: "4", name: "Acme North", sku: null, list_price: null, sort_name: "acme north" },
      { id: "7", name: "Acme South", sku: null, list_price: null, sort_name: "acme south" },
    ]]);
    const first = await searchOrderOptions(client, "company-a", { kind: "customer", query: "Acme", pageSize: 1 });
    await expect(searchOrderOptions(client, "company-a", {
      kind: "customer", query: "Other", pageSize: 1, cursor: first.nextCursor ?? undefined,
    })).rejects.toThrow("does not match this search");
  });
});
