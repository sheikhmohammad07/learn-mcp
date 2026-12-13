import { pathToFileURL } from "node:url";
import type { Client } from "pg";
import { Client as PgClient } from "pg";
import { requireSetting } from "./database-config";
import { forTenant } from "../src/tenant-db";

type Row = Record<string, unknown>;

const stagingTables = [
  "staging.flat_sales",
  "staging.flat_sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_items_2nf",
] as const;

async function copyStagingRows(client: Client, table: (typeof stagingTables)[number], rows: Row[], orgId: string) {
  const columns = Object.keys(rows[0] ?? {}).filter((column) => column !== "org_id");
  if (columns.length === 0) return;
  const quotedColumns = ["org_id", ...columns].map((column) => `"${column}"`).join(", ");
  const placeholders = ["$1", ...columns.map((_, index) => `$${index + 2}`)].join(", ");
  const sql = `INSERT INTO ${table} (${quotedColumns}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;
  for (const row of rows) await client.query(sql, [orgId, ...columns.map((column) => row[column])]);
}

export async function seedCompany(client: Client, targetOrgId: string): Promise<void> {
  const source = await forTenant({ client, orgId: "demo-stockroom" }, async (tx) => {
    const staged: Record<(typeof stagingTables)[number], Row[]> = {
      "staging.flat_sales": [],
      "staging.flat_sales_1nf": [],
      "staging.orders_2nf": [],
      "staging.products_2nf": [],
      "staging.order_items_2nf": [],
    };
    for (const table of stagingTables) {
      const result = await tx.query(`SELECT * FROM ${table} WHERE org_id = $1`, ["demo-stockroom"]);
      staged[table] = result.rows as Row[];
    }
    const [customers, categories, products, orders, items] = await Promise.all([
      tx.query("SELECT customer_id::text, customer_name, email, city FROM customers WHERE org_id = $1", ["demo-stockroom"]),
      tx.query("SELECT category_id::text, category_name FROM categories WHERE org_id = $1", ["demo-stockroom"]),
      tx.query(`SELECT p.product_id::text, p.product_sku, p.product_name, p.list_price::text, p.description, c.category_name
                  FROM products p JOIN categories c USING (org_id, category_id) WHERE p.org_id = $1`, ["demo-stockroom"]),
      tx.query(`SELECT o.order_id, o.order_date::text, c.email
                  FROM orders o JOIN customers c USING (org_id, customer_id) WHERE o.org_id = $1`, ["demo-stockroom"]),
      tx.query(`SELECT i.order_id, i.line_number, p.product_sku, i.quantity, i.unit_price::text
                  FROM order_items i JOIN products p USING (org_id, product_id) WHERE i.org_id = $1`, ["demo-stockroom"]),
    ]);
    return { staged, customers: customers.rows, categories: categories.rows, products: products.rows, orders: orders.rows, items: items.rows };
  });

  await forTenant({ client, orgId: targetOrgId }, async (tx) => {
    for (const table of stagingTables) await copyStagingRows(tx, table, source.staged[table], targetOrgId);

    for (const row of source.customers) {
      await tx.query("INSERT INTO customers (org_id, customer_name, email, city) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, email) DO NOTHING", [targetOrgId, row.customer_name, row.email, row.city]);
    }
    for (const row of source.categories) {
      await tx.query("INSERT INTO categories (org_id, category_name) VALUES ($1, $2) ON CONFLICT (org_id, category_name) DO NOTHING", [targetOrgId, row.category_name]);
    }
    const customerRows = await tx.query("SELECT customer_id::text, email FROM customers WHERE org_id = $1", [targetOrgId]);
    const customerIds = new Map(customerRows.rows.map((row) => [row.email as string, row.customer_id as string]));
    const categoryRows = await tx.query("SELECT category_id::text, category_name FROM categories WHERE org_id = $1", [targetOrgId]);
    const categoryIds = new Map(categoryRows.rows.map((row) => [row.category_name as string, row.category_id as string]));

    for (const row of source.products) {
      const categoryId = categoryIds.get(row.category_name as string);
      if (!categoryId) throw new Error("Demo category could not be copied.");
      await tx.query(
        `INSERT INTO products (org_id, product_sku, product_name, category_id, list_price, description)
         VALUES ($1, $2, $3, $4::bigint, $5::numeric, $6)
         ON CONFLICT (org_id, product_sku) DO UPDATE
           SET description = COALESCE(products.description, EXCLUDED.description)`,
        [targetOrgId, row.product_sku, row.product_name, categoryId, row.list_price, row.description],
      );
    }
    const productRows = await tx.query("SELECT product_id::text, product_sku FROM products WHERE org_id = $1", [targetOrgId]);
    const productIds = new Map(productRows.rows.map((row) => [row.product_sku as string, row.product_id as string]));

    for (const row of source.orders) {
      const customerId = customerIds.get(row.email as string);
      if (!customerId) throw new Error("Demo customer could not be copied.");
      await tx.query(
        "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3::bigint, $4::date) ON CONFLICT (org_id, order_id) DO NOTHING",
        [targetOrgId, row.order_id, customerId, row.order_date],
      );
    }
    for (const row of source.items) {
      const productId = productIds.get(row.product_sku as string);
      if (!productId) throw new Error("Demo product could not be copied.");
      await tx.query(
        "INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4::bigint, $5, $6::numeric) ON CONFLICT (org_id, order_id, line_number) DO NOTHING",
        [targetOrgId, row.order_id, row.line_number, productId, row.quantity, row.unit_price],
      );
    }
  });
}

async function main() {
  const args = process.argv.slice(2);
  const productionTarget = args.includes("--production");
  const database = args.find((argument) => argument.startsWith("--database="))?.slice("--database=".length)
    ?? (productionTarget ? "PRODUCTION_DATABASE_URL" : "DATABASE_URL");
  const targetOrgId = args
    .filter((argument) => argument !== "--production" && !argument.startsWith("--database="))[0]?.trim();
  if (!targetOrgId || targetOrgId === "demo-stockroom") {
    throw new Error("Pass your signed-in company ID: npm run db:seed -- [--production] [--database=<setting>] <org-id>");
  }

  const client = new PgClient({ connectionString: await requireSetting(database) });
  client.on("error", () => console.error("Seed database connection reported an error."));
  await client.connect();
  try {
    await seedCompany(client, targetOrgId);
    console.log(`Copied the demo sales dataset to the requested company in ${database}.`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Company seed failed. Check the database configuration and tenant data.");
    process.exitCode = 1;
  });
}
