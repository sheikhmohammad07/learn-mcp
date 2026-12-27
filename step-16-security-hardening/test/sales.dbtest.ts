import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../scripts/migrate";
import { configureConnectorLogin, connectorRoleName } from "../scripts/connector-role";
import { seedCompany } from "../scripts/seed-company";
import {
  answerBusinessQuestion, businessQuestions, compareSalesDesigns, createOrder,
  describeSalesSchema, getSalesSummary, listOrders,
} from "../src/sales";
import { forTenant } from "../src/tenant-db";

const businessTables = [
  "public.customers", "public.categories", "public.products", "public.orders", "public.order_items",
  "staging.flat_sales", "staging.flat_sales_1nf", "staging.orders_2nf",
  "staging.products_2nf", "staging.order_items_2nf",
] as const;

type CapturedQuery = { sql: string; values: unknown[] };
function recordQueries(database: Client) {
  const queries: CapturedQuery[] = [];
  const client = { query: async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values });
    return database.query(sql, values);
  } } as unknown as Client;
  return { client, queries };
}

function assertBusinessQueriesAreTenantScoped(queries: CapturedQuery[], orgId: string): void {
  const businessRelation = /\b(?:customers|categories|products|orders|order_items|flat_sales|flat_sales_1nf|orders_2nf|products_2nf|order_items_2nf)\b/i;
  for (const { sql, values } of queries) {
    const normalized = sql.replaceAll('"', "");
    if (/^\s*(?:select|with)\b/i.test(normalized) && businessRelation.test(normalized)
      && !/\b(?:information_schema|pg_catalog)\b/i.test(normalized)
      && !/\bpg_(?:class|constraint|namespace|attribute)\b/i.test(normalized)) {
      if (!/\b(?:[a-z_]\w*\.)?org_id\s*=\s*\$\d+/i.test(normalized)) {
        throw new Error(`Business query lacks a parameterized org_id filter: ${normalized}`);
      }
      const match = normalized.match(/\b(?:[a-z_]\w*\.)?org_id\s*=\s*\$(\d+)/i);
      if (match && values[Number(match[1]) - 1] !== orgId) {
        throw new Error("Business query scope does not use the verified company parameter.");
      }
    }
    if (/^\s*insert\s+into\s+/i.test(normalized) && businessRelation.test(normalized)) {
      const columns = normalized.match(/insert\s+into\s+[^ (]+\s*\(([^)]+)\)/i)?.[1] ?? "";
      if (!columns.split(",").some((column) => column.trim().toLowerCase() === "org_id") || values[0] !== orgId) {
        throw new Error(`Business write lacks the verified company parameter: ${normalized}`);
      }
    }
  }
}

let client: Client;
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !/learn_mcp_test/.test(new URL(connectionString).pathname)) {
    throw new Error("TEST_DATABASE_URL must target the disposable learn_mcp_test database.");
  }
  client = new Client({ connectionString });
  client.on("error", () => console.error("Test database connection reported an error."));
  await client.connect();
  await applyMigrations(client);
  await configureConnectorLogin(client, "integration-test-connector-password-0123456789");
  await seedCompany(client, "tenant-a");
  await seedCompany(client, "tenant-b");
  for (const [orgId, suffix, price] of [["tenant-a", "A", "12.50"], ["tenant-b", "B", "999.00"]] as const) {
    await forTenant({ client, orgId }, async (tx) => {
      await tx.query("INSERT INTO customers (org_id, customer_name, email, city) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [orgId, `Matrix ${suffix}`, `matrix-${suffix.toLowerCase()}@example.test`, `City ${suffix}`]);
      await tx.query("INSERT INTO categories (org_id, category_name) VALUES ($1,$2) ON CONFLICT DO NOTHING", [orgId, `Category ${suffix}`]);
      const category = await tx.query<{ category_id: string }>("SELECT category_id::text FROM categories WHERE org_id=$1 AND category_name=$2", [orgId, `Category ${suffix}`]);
      await tx.query("INSERT INTO products (org_id, product_sku, product_name, category_id, list_price) VALUES ($1,$2,$3,$4::bigint,$5::numeric) ON CONFLICT DO NOTHING", [orgId, `MATRIX-${suffix}`, `Product ${suffix}`, category.rows[0]?.category_id, price]);
      const customer = await tx.query<{ customer_id: string }>("SELECT customer_id::text FROM customers WHERE org_id=$1 AND email=$2", [orgId, `matrix-${suffix.toLowerCase()}@example.test`]);
      const product = await tx.query<{ product_id: string }>("SELECT product_id::text FROM products WHERE org_id=$1 AND product_sku=$2", [orgId, `MATRIX-${suffix}`]);
      await tx.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1,7001,$2::bigint,'2026-01-10') ON CONFLICT DO NOTHING", [orgId, customer.rows[0]?.customer_id]);
      await tx.query("INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ($1,7001,1,$2::bigint,2,$3::numeric) ON CONFLICT DO NOTHING", [orgId, product.rows[0]?.product_id, price]);
    });
  }
}, 60_000);
afterAll(async () => { if (client) await client.end(); });

describe("Neon tenant boundaries", () => {
  it("applies all migrations once and forces a PUBLIC tenant policy on each business table", async () => {
    expect(await applyMigrations(client)).toEqual([]);
    const secured = await client.query<{ table_name: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relname AS table_name, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE (n.nspname='public' AND c.relname=ANY($1::text[])) OR (n.nspname='staging' AND c.relname=ANY($2::text[]))`,
      [["customers", "categories", "products", "orders", "order_items"], ["flat_sales", "flat_sales_1nf", "orders_2nf", "products_2nf", "order_items_2nf"]],
    );
    expect(secured.rows).toHaveLength(businessTables.length);
    expect(secured.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);
    const policies = await client.query<{ is_public: boolean; qual: string; with_check: string }>(
      `SELECT 0::oid = ANY(p.polroles) AS is_public, pg_get_expr(p.polqual,p.polrelid) AS qual,
              pg_get_expr(p.polwithcheck,p.polrelid) AS with_check
         FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
         JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE (n.nspname='public' AND c.relname=ANY($1::text[])) OR (n.nspname='staging' AND c.relname=ANY($2::text[]))`,
      [["customers", "categories", "products", "orders", "order_items"], ["flat_sales", "flat_sales_1nf", "orders_2nf", "products_2nf", "order_items_2nf"]],
    );
    expect(policies.rows).toHaveLength(businessTables.length);
    for (const policy of policies.rows) {
      expect(policy.is_public).toBe(true);
      // pg_get_expr prints the text argument's cast on newer Postgres versions
      // (`current_setting('app.tenant_id'::text, true)`), so the cast is optional.
      expect(policy.qual).toMatch(/org_id\s*=\s*current_setting\('app\.tenant_id'(?:::text)?,\s*true\)/);
      expect(policy.with_check).toMatch(/org_id\s*=\s*current_setting\('app\.tenant_id'(?:::text)?,\s*true\)/);
    }
  });

  it("keeps the connector least-privileged and excludes unsafe views and functions", async () => {
    const role = await client.query<{ rolbypassrls: boolean; memberships: string }>(
      `SELECT r.rolbypassrls, (SELECT count(*)::text FROM pg_auth_members m WHERE m.member=r.oid) AS memberships
         FROM pg_roles r WHERE r.rolname=$1`, [connectorRoleName]);
    expect(role.rows[0]).toEqual({ rolbypassrls: false, memberships: "0" });
    for (const table of businessTables) expect(await client.query("SELECT has_table_privilege($1,$2,'TRUNCATE') AS allowed", [connectorRoleName, table]).then((r) => r.rows[0]?.allowed)).toBe(false);
    const unsafeViews = await client.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('public','staging') AND c.relkind IN ('v','m')
          AND has_table_privilege($1,c.oid,'SELECT')`, [connectorRoleName]);
    expect(unsafeViews.rows).toEqual([]);
    const unsafeFunctions = await client.query(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname IN ('public','staging') AND p.prosecdef
          AND has_function_privilege($1,p.oid,'EXECUTE')`, [connectorRoleName]);
    expect(unsafeFunctions.rows).toEqual([]);
    const schema = await forTenant({ client, orgId: "demo-stockroom" }, describeSalesSchema);
    expect(schema.columns.some((row) => row.table_name === "orders" && row.column_name === "order_id")).toBe(true);
  });

  it("runs every business tool inside one tenant transaction and returns only that company's rows", async () => {
    await client.query(`SET ROLE ${connectorRoleName}`);
    try {
      for (const table of businessTables) {
        const result = await forTenant({ client, orgId: "tenant-a" }, (tx) => tx.query<{ org_id: string }>(`SELECT org_id FROM ${table}`));
        expect(result.rows.length).toBeGreaterThan(0);
        expect(result.rows.every((row) => row.org_id === "tenant-a")).toBe(true);
      }
      const schema = await forTenant({ client, orgId: "tenant-a" }, describeSalesSchema);
      expect(schema.columns.some((row) => row.table_name === "orders")).toBe(true);
      for (const question of businessQuestions) {
        const rows = await forTenant({ client, orgId: "tenant-a" }, (tx) => answerBusinessQuestion(tx, "tenant-a", question, 2026));
        expect(JSON.stringify(rows)).not.toContain("Matrix B");
      }
      // The matrix order below exists only in the relational design, so the
      // two designs are compared on 2025, the year both hold the same rows.
      const comparison = await forTenant({ client, orgId: "tenant-a" }, (tx) => compareSalesDesigns(tx, "tenant-a", "monthly_revenue", 2025));
      expect(comparison.matches).toBe(true);
      const page = await forTenant({ client, orgId: "tenant-a" }, (tx) => listOrders(tx, "tenant-a", { limit: 10, fromDate: "2026-01-01", toDate: "2026-02-01" }));
      expect(page.orders).toHaveLength(1);
      expect(page.orders[0]?.customer_name).toBe("Matrix A");
      for (const group of ["month", "product", "customer"] as const) {
        const summary = await forTenant({ client, orgId: "tenant-a" }, (tx) => getSalesSummary(tx, "tenant-a", "2026-01-01", "2026-02-01", group));
        expect(JSON.stringify(summary)).not.toContain("Matrix B");
      }
      const ids = await forTenant({ client, orgId: "tenant-a" }, async (tx) => {
        const customer = await tx.query<{ id: string }>("SELECT customer_id::text AS id FROM customers WHERE org_id=$1 AND email=$2", ["tenant-a", "matrix-a@example.test"]);
        const product = await tx.query<{ id: string }>("SELECT product_id::text AS id FROM products WHERE org_id=$1 AND product_sku=$2", ["tenant-a", "MATRIX-A"]);
        return { customer: customer.rows[0]?.id ?? "", product: product.rows[0]?.id ?? "" };
      });
      const otherCustomer = await forTenant({ client, orgId: "tenant-b" }, async (tx) =>
        (await tx.query<{ id: string }>("SELECT customer_id::text AS id FROM customers WHERE org_id=$1 AND email=$2", ["tenant-b", "matrix-b@example.test"])).rows[0]?.id ?? "");
      const unavailable = async (customerId: string) => {
        try {
          await forTenant({ client, orgId: "tenant-a" }, (tx) => createOrder(tx, "tenant-a", { customerId, items: [{ productId: ids.product, quantity: 1 }] }));
          return "unexpected-success";
        } catch (error) { return error instanceof Error ? error.message : "unknown-error"; }
      };
      expect(await unavailable("999999999999999999")).toBe("CUSTOMER_OR_PRODUCT_UNAVAILABLE");
      expect(await unavailable(otherCustomer)).toBe("CUSTOMER_OR_PRODUCT_UNAVAILABLE");
      const created = await forTenant({ client, orgId: "tenant-a" }, (tx) => createOrder(tx, "tenant-a", { customerId: ids.customer, items: [{ productId: ids.product, quantity: 3 }] }));
      expect(created.total).toBe("37.50");
      const before = await forTenant({ client, orgId: "tenant-a" }, async (tx) => (await tx.query("SELECT count(*)::int AS n FROM orders WHERE org_id=$1", ["tenant-a"])).rows[0]?.n);
      await expect(forTenant({ client, orgId: "tenant-a" }, (tx) => createOrder(tx, "tenant-a", { customerId: "999999999999999999999", items: [{ productId: ids.product, quantity: 1 }] }))).rejects.toThrow();
      const after = await forTenant({ client, orgId: "tenant-a" }, async (tx) => (await tx.query("SELECT count(*)::int AS n FROM orders WHERE org_id=$1", ["tenant-a"])).rows[0]?.n);
      expect(after).toBe(before);
      await expect(forTenant({ client, orgId: "tenant-a" }, (tx) => tx.query("TRUNCATE customers"))).rejects.toThrow();
    } finally { await client.query("RESET ROLE"); }
    // Postgres checks foreign keys before BEFORE TRUNCATE triggers, so the
    // owner-side check uses a leaf table (order_items) that no other table
    // references; the trigger then raises its own error.
    await expect(forTenant({ client, orgId: "tenant-a" }, (tx) => tx.query("TRUNCATE order_items"))).rejects.toThrow(/TRUNCATE is disabled/);
  });

  it("proves the data matrix catches a permissive WITH CHECK and a tool call outside forTenant", async () => {
    await client.query(`GRANT INSERT ON customers, categories, products, orders, order_items, staging.flat_sales, staging.flat_sales_1nf, staging.orders_2nf, staging.products_2nf, staging.order_items_2nf TO ${connectorRoleName}`);
    await client.query(`SET ROLE ${connectorRoleName}`);
    let baselineRejected = false;
    try {
      await forTenant({ client, orgId: "tenant-a" }, (tx) => tx.query("INSERT INTO customers (org_id, customer_name, email, city) VALUES ('tenant-b','probe','probe@example.test','probe')"));
    } catch { baselineRejected = true; }
    await client.query("RESET ROLE");
    expect(baselineRejected).toBe(true);

    await client.query("ALTER POLICY tenant_isolation ON public.customers WITH CHECK (true)");
    await client.query(`SET ROLE ${connectorRoleName}`);
    let matrixReportedPolicyBug = false;
    try {
      await forTenant({ client, orgId: "tenant-a" }, (tx) => tx.query("INSERT INTO customers (org_id, customer_name, email, city) VALUES ('tenant-b','probe','probe@example.test','probe')"));
      matrixReportedPolicyBug = true;
    } catch { /* A correctly enforced WITH CHECK rejects the write. */ }
    await client.query("RESET ROLE");
    await client.query("ALTER POLICY tenant_isolation ON public.customers WITH CHECK (org_id = current_setting('app.tenant_id', true))");
    expect(matrixReportedPolicyBug).toBe(true);
    await forTenant({ client, orgId: "tenant-b" }, (tx) => tx.query("DELETE FROM customers WHERE org_id=$1 AND email=$2", ["tenant-b", "probe@example.test"]));
    await client.query(`SET ROLE ${connectorRoleName}`);
    try {
      const outside = await listOrders(client, "tenant-a", { limit: 10 });
      const matrixCaughtMissingTenantTransaction = outside.orders.length === 0;
      expect(matrixCaughtMissingTenantTransaction).toBe(true);
    } finally { await client.query("RESET ROLE"); }
  });

  it("documents and detects the unscoped-query blind spot with a bypass-role SQL check", async () => {
    const bypass = await client.query<{ bypasses: boolean }>("SELECT rolsuper OR rolbypassrls AS bypasses FROM pg_roles WHERE rolname=current_user");
    expect(bypass.rows[0]?.bypasses).toBe(true);
    await client.query(`SET ROLE ${connectorRoleName}`);
    let visibleRows: Array<{ org_id: string }> = [];
    try {
      visibleRows = (await forTenant({ client, orgId: "tenant-a" }, (tx) => tx.query<{ org_id: string }>("SELECT org_id FROM customers"))).rows;
    } finally { await client.query("RESET ROLE"); }
    expect(visibleRows.length).toBeGreaterThan(0);
    expect(visibleRows.every((row) => row.org_id === "tenant-a")).toBe(true);
    expect(() => assertBusinessQueriesAreTenantScoped([{ sql: "SELECT org_id FROM customers", values: [] }], "tenant-a")).toThrow(/lacks a parameterized org_id filter/);

    const traced = recordQueries(client);
    await forTenant({ client: traced.client, orgId: "tenant-a" }, async (tx) => {
      await describeSalesSchema(tx);
      for (const question of businessQuestions) await answerBusinessQuestion(tx, "tenant-a", question, 2026);
      await compareSalesDesigns(tx, "tenant-a", "monthly_revenue", 2026);
      await listOrders(tx, "tenant-a", { limit: 10 });
      for (const group of ["month", "product", "customer"] as const) await getSalesSummary(tx, "tenant-a", "2026-01-01", "2026-02-01", group);
      const customer = await tx.query<{ id: string }>("SELECT customer_id::text AS id FROM customers WHERE org_id=$1 AND email=$2", ["tenant-a", "matrix-a@example.test"]);
      const product = await tx.query<{ id: string }>("SELECT product_id::text AS id FROM products WHERE org_id=$1 AND product_sku=$2", ["tenant-a", "MATRIX-A"]);
      await createOrder(tx, "tenant-a", { customerId: customer.rows[0]?.id ?? "", items: [{ productId: product.rows[0]?.id ?? "", quantity: 1 }] });
    });
    assertBusinessQueriesAreTenantScoped(traced.queries, "tenant-a");
    const listQuery = traced.queries.find(({ sql }) => /FROM orders o/i.test(sql) && /LIMIT \$\d+/i.test(sql));
    expect(listQuery).toBeDefined();
    // The list query's only filter may be the tenant clause (no dates here),
    // so the `AND` after it is optional when removing it.
    const unscopedToolQuery = listQuery?.sql.replace(/o\.org_id\s*=\s*\$1(?:\s+AND)?\s*/i, "") ?? "";
    expect(() => assertBusinessQueriesAreTenantScoped([{ sql: unscopedToolQuery, values: listQuery?.values ?? [] }], "tenant-a")).toThrow(/lacks a parameterized org_id filter/);
  });
});
