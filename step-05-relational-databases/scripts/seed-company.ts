import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { requireSetting } from "./database-config";

async function main() {
  const targetOrgId = process.argv[2]?.trim();
  if (!targetOrgId || targetOrgId === "demo-stockroom") {
    throw new Error("Pass your signed-in company ID: npm run db:seed -- <org-id>");
  }

  const client = new Client({ connectionString: await requireSetting("DATABASE_URL") });
  client.on("error", (error: Error) => console.error("Seed database connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO staging.flat_sales SELECT $1, order_id, line_number, order_date, customer_name, customer_email, city, product_sku, product_name, category_name, list_price, quantity, unit_price FROM staging.flat_sales WHERE org_id = 'demo-stockroom' ON CONFLICT (org_id, order_id, line_number) DO NOTHING",
      [targetOrgId],
    );
    await client.query(
      "INSERT INTO staging.flat_sales_1nf SELECT $1, order_id, line_number, order_date, customer_name, customer_email, city, product_sku, product_name, category_name, list_price, quantity, unit_price FROM staging.flat_sales_1nf WHERE org_id = 'demo-stockroom' ON CONFLICT (org_id, order_id, line_number) DO NOTHING",
      [targetOrgId],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_name, email, city) SELECT $1, customer_name, email, city FROM customers WHERE org_id = 'demo-stockroom' ON CONFLICT (org_id, email) DO NOTHING",
      [targetOrgId],
    );
    await client.query(
      "INSERT INTO categories (org_id, category_name) SELECT $1, category_name FROM categories WHERE org_id = 'demo-stockroom' ON CONFLICT (org_id, category_name) DO NOTHING",
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO products (org_id, product_sku, product_name, category_id, list_price)
       SELECT $1, p.product_sku, p.product_name, c.category_id, p.list_price
         FROM products p JOIN categories source_c ON source_c.org_id = p.org_id AND source_c.category_id = p.category_id
         JOIN categories c ON c.org_id = $1 AND c.category_name = source_c.category_name
        WHERE p.org_id = 'demo-stockroom' ON CONFLICT (org_id, product_sku) DO NOTHING`,
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1, o.order_id, c.customer_id, o.order_date FROM orders o
       JOIN customers old_c ON old_c.org_id = o.org_id AND old_c.customer_id = o.customer_id
       JOIN customers c ON c.org_id = $1 AND c.email = old_c.email
       WHERE o.org_id = 'demo-stockroom' ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
       SELECT $1, i.order_id, i.line_number, p.product_id, i.quantity, i.unit_price FROM order_items i
       JOIN products old_p ON old_p.org_id = i.org_id AND old_p.product_id = i.product_id
       JOIN products p ON p.org_id = $1 AND p.product_sku = old_p.product_sku
       WHERE i.org_id = 'demo-stockroom' ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [targetOrgId],
    );
    await client.query("COMMIT");
    console.log("Copied the demo sales dataset to the requested company.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error("Company seed failed:", error);
    process.exitCode = 1;
  });
}
