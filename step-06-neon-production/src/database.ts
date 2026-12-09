import { env } from "cloudflare:workers";
import type { Client } from "pg";
import type { TenantContext } from "./tenant-security";
import { runTenantTransaction } from "./tenant-db";

export async function withTenantDatabase<T>(
  tenant: Pick<TenantContext, "orgId">,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", () => console.error("Hyperdrive database connection reported an error."));

  try {
    await client.connect();
    return await runTenantTransaction(client, tenant.orgId, work);
  } finally {
    await client.end().catch(() => undefined);
  }
}
