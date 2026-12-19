// Throwaway read-only check: deletes itself after use (see shell command below).
import { readFileSync } from "node:fs";
import { Client } from "pg";

const vars = readFileSync(new URL("../.migration.vars", import.meta.url), "utf8");
const url = vars.split(/\r?\n/).find((line) => line.startsWith("DATABASE_URL="))!.slice("DATABASE_URL=".length).trim();

const orgId = process.argv[2] ?? "demo-stockroom";
const client = new Client({ connectionString: url });
await client.connect();
try {
  for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
    const result = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
    console.log(`${table}: ${result.rows[0].n}`);
  }
} finally {
  await client.end();
}
