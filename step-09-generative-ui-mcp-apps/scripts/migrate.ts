import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { readSetting, requireSetting } from "./database-config";
import { configureConnectorLogin } from "./connector-role";
import { forTenant } from "../src/tenant-db";

const migrationsDirectory = new URL("../db/migrations/", import.meta.url);

export async function applyMigrations(client: Client, through?: string): Promise<string[]> {
  await client.query("CREATE TABLE IF NOT EXISTS public._schema_migrations (filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
  await client.query("SELECT pg_advisory_lock(524005)");
  const appliedNow: string[] = [];

  try {
    const availableFiles = (await readdir(migrationsDirectory))
      .filter((filename) => /^\d{3}_[a-z0-9_]+\.sql$/.test(filename))
      .sort();

    const targetIndex = through ? availableFiles.indexOf(through) : availableFiles.length - 1;
    if (through && targetIndex === -1) {
      throw new Error(`${through} is not a numbered migration in db/migrations.`);
    }
    const files = availableFiles.slice(0, targetIndex + 1);

    for (const filename of files) {
      const sql = await readFile(new URL(filename, migrationsDirectory), "utf8");
      // Hash the normalized line endings: the same file is CRLF on a Windows
      // checkout and LF on Linux, and a record written before this guard
      // normalized may hold either form, so a record is accepted in either.
      const checksum = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
      const recordedForms = new Set([checksum, createHash("sha256").update(sql).digest("hex")]);
      const previous = await client.query<{ checksum: string }>(
        "SELECT checksum FROM public._schema_migrations WHERE filename = $1",
        [filename],
      );
      if (previous.rows.length > 0) {
        if (!recordedForms.has(previous.rows[0].checksum)) {
          throw new Error(`${filename} changed after it was applied. Add a new numbered migration instead.`);
        }
        continue;
      }

      await forTenant({ client, orgId: "demo-stockroom" }, async (tx) => {
        await tx.query(sql);
        await tx.query(
          "INSERT INTO public._schema_migrations (filename, checksum) VALUES ($1, $2)",
          [filename, checksum],
        );
      });
      appliedNow.push(filename);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(524005)");
  }

  return appliedNow;
}

async function main() {
  const productionTarget = process.argv.includes("--production");
  const targetFlag = process.argv.indexOf("--to");
  const through = targetFlag >= 0 ? process.argv[targetFlag + 1] : undefined;
  if (targetFlag >= 0 && !through) {
    throw new Error("Pass the migration filename after --to, for example --to 002_first_normal_form.sql.");
  }
  const connectionString = await requireSetting(productionTarget ? "PRODUCTION_DATABASE_URL" : "DATABASE_URL");
  const client = new Client({ connectionString });
  client.on("error", () => console.error("Migration database connection reported an error."));
  await client.connect();
  try {
    const migrations = await applyMigrations(client, through);
    await configureConnectorLogin(client, await readSetting("CONNECTOR_DATABASE_PASSWORD"));
    console.log(migrations.length ? `Applied: ${migrations.join(", ")}` : "Database is already up to date.");
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Database migration failed. Check the database configuration and numbered SQL migrations.");
    process.exitCode = 1;
  });
}
