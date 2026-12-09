import type { Client } from "pg";
import type { TenantContext } from "./tenant-security";

export type TenantExecutionContext = Pick<TenantContext, "orgId"> & {
  /** Present only for local owner scripts and disposable database tests. */
  client?: Client;
  /** The Worker passes its Hyperdrive binding; it is never accepted from tool input. */
  connectionString?: string;
};

export async function forTenant<T>(
  ctx: TenantExecutionContext,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  let client = ctx.client;
  const ownsClient = !client;

  if (!client) {
    if (!ctx.connectionString) throw new Error("Tenant database connection is not configured.");
    const { Client: PgClient } = await import("pg");
    client = new PgClient({ connectionString: ctx.connectionString });
    client.on("error", () => console.error("Tenant database connection reported an error."));
  }

  try {
    if (ownsClient) await client.connect();
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    if (ownsClient) await client.end().catch(() => undefined);
  }
}
