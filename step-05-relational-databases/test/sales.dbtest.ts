import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../scripts/migrate";
import { answerBusinessQuestion, compareSalesDesigns, describeSalesSchema } from "../src/sales";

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
});
