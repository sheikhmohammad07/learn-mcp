import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { readSetting, readSettingNames, requireSetting } from "./database-config";
import { configureConnectorLogin } from "./connector-role";
import { applyMigrations } from "./migrate";

type TenantRoute = { tier: "shared" | "enterprise"; database_binding_name: string | null };

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "Unknown error";
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s'"<>]+/gi, "[database URL redacted]")
    .replace(/(password\s*[:=]\s*)[^,\s;]+/gi, "$1[redacted]");
}

function findTenantRows(value: unknown): TenantRoute[] | null {
  if (Array.isArray(value)) {
    if (value.every((item) => item && typeof item === "object" &&
      "tier" in item && "database_binding_name" in item)) {
      return value as TenantRoute[];
    }
    for (const item of value) {
      const result = findTenantRows(item);
      if (result) return result;
    }
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) {
      const result = findTenantRows(item);
      if (result) return result;
    }
  }
  return null;
}

function listTenantRoutes(): TenantRoute[] {
  const config = readFileSync(new URL("../cloudflare.config.ts", import.meta.url), "utf8");
  const authBinding = config.match(/AUTH_DB\s*:\s*bindings\.d1\s*\(\s*\{([\s\S]*?)\}\s*\)/);
  const databaseId = authBinding?.[1].match(/\bid\s*:\s*["']([0-9a-f-]{36})["']/i)?.[1];
  if (!databaseId) throw new Error("Could not find the AUTH_DB ID in cloudflare.config.ts.");
  const cfCli = fileURLToPath(new URL("../node_modules/cf/bin/cf", import.meta.url));
  const output = execFileSync(process.execPath, [
    cfCli, "d1", "query", databaseId,
    "--sql", "SELECT DISTINCT tier, database_binding_name FROM tenants ORDER BY tier, database_binding_name",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("cf did not return JSON while reading tenant routes from AUTH_DB.");
  }
  const rows = findTenantRows(parsed);
  if (!rows) throw new Error("Could not find tenant routes in the AUTH_DB query result.");
  if (rows.some((row) => row.tier !== "shared" && row.tier !== "enterprise")) {
    throw new Error("AUTH_DB contains an unsupported tenant tier.");
  }
  if (rows.some((row) => row.tier === "enterprise" && (!row.database_binding_name || !/^[A-Z][A-Z0-9_]*$/.test(row.database_binding_name)))) {
    throw new Error("AUTH_DB contains an enterprise tenant without a valid Hyperdrive binding name.");
  }
  const routes = new Map<string, TenantRoute>();
  for (const row of rows) routes.set(row.tier === "shared" ? "shared" : `enterprise:${row.database_binding_name}`, row);
  return [...routes.values()];
}

async function migrateRoute(route: TenantRoute, production: boolean, through?: string): Promise<void> {
  const suffix = route.tier === "shared" ? "" : `_${route.database_binding_name}`;
  const urlName = `${production ? "PRODUCTION_DATABASE_URL" : "DATABASE_URL"}${suffix}`;
  const passwordName = `CONNECTOR_DATABASE_PASSWORD${suffix}`;
  const connectionString = await requireSetting(urlName);
  const client = new Client({ connectionString });
  client.on("error", () => console.error("Migration database connection reported an error."));
  await client.connect();
  try {
    const applied = await applyMigrations(client, through);
    await configureConnectorLogin(client, await readSetting(passwordName));
    const label = route.tier === "shared" ? "shared database" : `dedicated database ${route.database_binding_name}`;
    console.log(`${label}: ${applied.length ? `applied ${applied.join(", ")}` : "already up to date"}`);
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const production = process.argv.includes("--production");
  const targetFlag = process.argv.indexOf("--to");
  const through = targetFlag >= 0 ? process.argv[targetFlag + 1] : undefined;
  if (targetFlag >= 0 && !through) throw new Error("Pass the migration filename after --to.");
  const routesByKey = new Map<string, TenantRoute>([["shared", { tier: "shared", database_binding_name: null }]]);
  for (const route of listTenantRoutes()) routesByKey.set(
    route.tier === "shared" ? "shared" : `enterprise:${route.database_binding_name}`,
    route,
  );
  const urlPrefix = production ? "PRODUCTION_DATABASE_URL_" : "DATABASE_URL_";
  for (const name of await readSettingNames(urlPrefix)) {
    const bindingName = name.slice(urlPrefix.length);
    if (!/^[A-Z][A-Z0-9_]*$/.test(bindingName)) continue;
    routesByKey.set(`enterprise:${bindingName}`, { tier: "enterprise", database_binding_name: bindingName });
  }
  const routes = [...routesByKey.values()];
  for (const route of routes) await migrateRoute(route, production, through);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(`Tenant database migration failed: ${safeErrorMessage(error)}`);
    process.exitCode = 1;
  });
}
