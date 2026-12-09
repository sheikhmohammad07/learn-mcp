import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../scripts/migrate";
import { configureConnectorLogin, connectorRoleName } from "../scripts/connector-role";
import { answerBusinessQuestion, compareSalesDesigns, createOrder, describeSalesSchema, getSalesSummary, listOrders } from "../src/sales";
import { runTenantTransaction } from "../src/tenant-db";

let client: Client;

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("TEST_DATABASE_URL must point at the disposable test database.");
  if (!/learn_mcp_test/.test(new URL(connectionString).pathname)) {
    throw new Error("Refusing to run integration tests unless the database is named learn_mcp_test.");
  }
  client = new Client({ connectionString });
  client.on("error", (error: Error) => console.error("Test database connection error:", error.message));
  await client.connect();
  await applyMigrations(client);
  await configureConnectorLogin(client, "integration-test-connector-password-0123456789");
}, 60_000);

afterAll(async () => {
  if (client) await client.end();
});

describe("Neon sales queries against disposable Postgres", () => {
  it("applies numbered migrations once and preserves their order", async () => {
    expect(await applyMigrations(client)).toEqual([]);
    const result = await client.query("SELECT filename FROM public._schema_migrations ORDER BY filename");
    expect(result.rows.map((row) => row.filename)).toEqual([
      "001_create_flat_sales.sql",
      "002_first_normal_form.sql",
      "003_second_normal_form.sql",
      "004_third_normal_form.sql",
      "005_connector_role_and_order_ids.sql",
      "006_tenant_row_security.sql",
    ]);
  });

  it("exposes real table columns and key constraints", async () => {
    const schema = await describeSalesSchema(client);
    expect(schema.columns.some((row) => row.table_name === "order_items" && row.column_name === "unit_price")).toBe(true);
    expect(schema.constraints.some((row) => row.table_name === "order_items" && row.constraint_type === "FOREIGN KEY")).toBe(true);
  });

  it("answers parameterized questions only for the requested company", async () => {
    const demo = await answerBusinessQuestion(client, "demo-stockroom", "top_products", 2025);
    expect(demo.length).toBeGreaterThan(0);
    expect(await answerBusinessQuestion(client, "other-company", "top_products", 2025)).toEqual([]);
    expect(await answerBusinessQuestion(client, "demo-stockroom' OR '1'='1", "top_products", 2025)).toEqual([]);
  });

  it("compares one named question across the flat and normalized designs", async () => {
    const comparison = await compareSalesDesigns(client, "demo-stockroom", "monthly_revenue", 2025);
    expect(comparison.flat.length).toBeGreaterThan(0);
    expect(comparison.matches).toBe(true);
    expect(comparison.differences.flatOnly).toEqual([]);
    expect(comparison.differences.normalizedOnly).toEqual([]);
    const flatRevenue = comparison.flat.reduce((total, row) => total + Number(row.revenue), 0);
    const normalizedRevenue = comparison.normalized.reduce((total, row) => total + Number(row.revenue), 0);
    expect(normalizedRevenue).toBe(flatRevenue);
  });

  it("enforces company-scoped foreign keys in Postgres", async () => {
    await client.query("INSERT INTO customers (org_id, customer_name, email, city) VALUES ('tenant-a', 'A', 'a@example.test', 'A')");
    await client.query("INSERT INTO categories (org_id, category_name) VALUES ('tenant-a', 'Test')");
    await client.query("INSERT INTO products (org_id, product_sku, product_name, category_id, list_price) VALUES ('tenant-a', 'A-1', 'A product', (SELECT category_id FROM categories WHERE org_id='tenant-a' AND category_name='Test'), 1)");
    await client.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('tenant-a', 1, (SELECT customer_id FROM customers WHERE org_id='tenant-a' AND email='a@example.test'), '2025-01-01')");
    const product = await client.query("SELECT product_id FROM products WHERE org_id='tenant-a' AND product_sku='A-1'");
    await expect(client.query(
      "INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ('tenant-b', 1, 1, $1, 1, 1)",
      [product.rows[0].product_id],
    )).rejects.toThrow();
  });

  it("uses a non-bypass connector and enforces tenant transactions, pagination, summaries, and atomic writes", async () => {
    const role = await client.query<{ rolbypassrls: boolean }>(
      "SELECT rolbypassrls FROM pg_roles WHERE rolname = $1",
      [connectorRoleName],
    );
    expect(role.rows[0]?.rolbypassrls).toBe(false);
    const memberships = await client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)",
      [connectorRoleName],
    );
    expect(memberships.rows[0]?.count).toBe("0");

    const secured = await client.query<{ table_schema: string; table_name: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT n.nspname AS table_schema, c.relname AS table_name,
              c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE (n.nspname = 'public' AND c.relname = ANY($1::text[]))
           OR (n.nspname = 'staging' AND c.relkind = 'r')
        ORDER BY n.nspname, c.relname`,
      [["customers", "categories", "products", "orders", "order_items"]],
    );
    expect(secured.rows).toHaveLength(10);
    expect(secured.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);

    const permissions = await client.query<{ can_insert: boolean; can_update: boolean; can_delete: boolean; can_truncate: boolean; can_create: boolean }>(
      `SELECT has_table_privilege($1, 'public.orders', 'INSERT') AS can_insert,
              has_table_privilege($1, 'public.orders', 'UPDATE') AS can_update,
              has_table_privilege($1, 'public.orders', 'DELETE') AS can_delete,
              has_table_privilege($1, 'public.orders', 'TRUNCATE') AS can_truncate,
              has_schema_privilege($1, 'public', 'CREATE') AS can_create`,
      [connectorRoleName],
    );
    expect(permissions.rows[0]).toEqual({ can_insert: true, can_update: false, can_delete: false, can_truncate: false, can_create: false });

    await client.query("INSERT INTO customers (org_id, customer_name, email, city) VALUES ('tenant-a', 'A Customer', 'a@tenant.test', 'A'), ('tenant-b', 'B Customer', 'b@tenant.test', 'B') ON CONFLICT DO NOTHING");
    await client.query("INSERT INTO categories (org_id, category_name) VALUES ('tenant-a', 'A Category'), ('tenant-b', 'B Category') ON CONFLICT DO NOTHING");
    await client.query(`INSERT INTO products (org_id, product_sku, product_name, category_id, list_price)
      SELECT c.org_id, c.org_id || '-sku', c.org_id || ' product', c.category_id, CASE WHEN c.org_id = 'tenant-a' THEN 12.50 ELSE 999.00 END
        FROM categories c WHERE c.org_id IN ('tenant-a', 'tenant-b') ON CONFLICT DO NOTHING`);
    await client.query(`INSERT INTO orders (org_id, order_id, customer_id, order_date)
      SELECT c.org_id, 7001, c.customer_id, '2026-01-10' FROM customers c WHERE c.org_id IN ('tenant-a', 'tenant-b') ON CONFLICT DO NOTHING`);
    await client.query(`INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
      SELECT p.org_id, 7001, 1, p.product_id, 2, p.list_price FROM products p WHERE p.org_id IN ('tenant-a', 'tenant-b') ON CONFLICT DO NOTHING`);
    for (const table of [
      "staging.flat_sales", "staging.flat_sales_1nf", "staging.orders_2nf",
      "staging.products_2nf", "staging.order_items_2nf",
    ]) {
      const source = await client.query(`SELECT * FROM ${table} WHERE org_id = 'demo-stockroom' LIMIT 1`);
      const row = source.rows[0] as Record<string, unknown> | undefined;
      if (!row) throw new Error(`No demo row available for ${table} RLS test.`);
      const columns = Object.keys(row).filter((column) => column !== "org_id");
      const quoted = ["org_id", ...columns].map((column) => `"${column}"`).join(", ");
      const placeholders = ["$1", ...columns.map((_, index) => `$${index + 2}`)].join(", ");
      for (const orgId of ["tenant-a", "tenant-b"]) {
        await client.query(
          `INSERT INTO ${table} (${quoted}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          [orgId, ...columns.map((column) => row[column])],
        );
      }
    }
    const customer = await client.query<{ customer_id: string }>("SELECT customer_id::text FROM customers WHERE org_id = 'tenant-a'");
    const customerB = await client.query<{ customer_id: string }>("SELECT customer_id::text FROM customers WHERE org_id = 'tenant-b'");
    const product = await client.query<{ product_id: string }>("SELECT product_id::text FROM products WHERE org_id = 'tenant-a'");

    await client.query(`SET ROLE ${connectorRoleName}`);
    try {
      const scoped = await runTenantTransaction(client, "tenant-a", async (tx) => {
        const customers = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM customers");
        const orders = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM orders");
        return { customers: customers.rows[0]?.count, orders: orders.rows[0]?.count };
      });
      expect(scoped).toEqual({ customers: "1", orders: "1" });
      for (const table of [
        "public.customers", "public.categories", "public.products", "public.orders", "public.order_items",
        "staging.flat_sales", "staging.flat_sales_1nf", "staging.orders_2nf",
        "staging.products_2nf", "staging.order_items_2nf",
      ]) {
        const rows = await runTenantTransaction(client, "tenant-a", (tx) => tx.query<{ org_id: string }>(`SELECT org_id FROM ${table}`));
        expect(rows.rows.length).toBeGreaterThan(0);
        expect(rows.rows.every((row) => row.org_id === "tenant-a")).toBe(true);
      }
      const unsetTenant = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM orders");
      expect(unsetTenant.rows[0]?.count).toBe("0");
      await expect(client.query(
        "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('tenant-a', 8000, $1::bigint, '2026-01-11')",
        [customer.rows[0].customer_id],
      )).rejects.toThrow();

      await expect(runTenantTransaction(client, "tenant-a", async (tx) => {
        await tx.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('tenant-b', 8001, $1::bigint, '2026-01-11')", [customerB.rows[0].customer_id]);
      })).rejects.toThrow();

      const created = await runTenantTransaction(client, "tenant-a", (tx) => createOrder(tx, "tenant-a", {
        customerId: customer.rows[0].customer_id,
        orderDate: "2026-01-12",
        items: [{ productId: product.rows[0].product_id, quantity: 3 }],
      }));
      expect(created.total).toBe("37.50");

      const firstPage = await runTenantTransaction(client, "tenant-a", (tx) => listOrders(tx, "tenant-a", { limit: 1 }));
      expect(firstPage.orders).toHaveLength(1);
      expect(firstPage.hasMore).toBe(true);
      expect(firstPage.nextCursor).toBeTruthy();
      const secondPage = await runTenantTransaction(client, "tenant-a", (tx) => listOrders(tx, "tenant-a", { limit: 1, cursor: firstPage.nextCursor ?? undefined }));
      expect(secondPage.orders).toHaveLength(1);
      expect(secondPage.orders[0]?.order_id).not.toBe(firstPage.orders[0]?.order_id);
      await expect(runTenantTransaction(client, "tenant-a", (tx) => listOrders(tx, "tenant-a", {
        limit: 1, cursor: firstPage.nextCursor ?? undefined, fromDate: "2026-01-01",
      }))).rejects.toThrow(/does not match these filters/);

      const summary = await runTenantTransaction(client, "tenant-a", (tx) =>
        getSalesSummary(tx, "tenant-a", "2026-01-01", "2026-02-01", "product"));
      expect(summary).toHaveLength(1);
      expect(summary[0]?.revenue).toBe("62.50");

      const before = await runTenantTransaction(client, "tenant-a", async (tx) => {
        const result = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM orders");
        return result.rows[0]?.count;
      });
      await expect(runTenantTransaction(client, "tenant-a", (tx) => createOrder(tx, "tenant-a", {
        customerId: customer.rows[0].customer_id,
        orderDate: "2026-01-13",
        items: [{ productId: product.rows[0].product_id, quantity: -1 }],
      }))).rejects.toThrow();
      const after = await runTenantTransaction(client, "tenant-a", async (tx) => {
        const result = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM orders");
        return result.rows[0]?.count;
      });
      expect(after).toBe(before);
    } finally {
      await client.query("RESET ROLE");
    }
  });
});
