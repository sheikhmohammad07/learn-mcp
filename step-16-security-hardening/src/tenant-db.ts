import type { Client } from "pg";
import type { TenantContext } from "./tenant-security";
import { tenantKey } from "./tenant";

type HyperdriveBinding = { connectionString: string };
type TenantBindings = { HYPERDRIVE: HyperdriveBinding };

export type TenantExecutionContext = Pick<TenantContext, "orgId"> & {
  /** Present only for local owner scripts and disposable database tests. */
  client?: Client;
  /** The Worker passes its Hyperdrive binding; it is never accepted from tool input. */
  connectionString?: string;
};

/** Selects a business database from verified tenant metadata, then applies RLS context. */
export async function withTenantDatabase<T, Bindings extends TenantBindings>(
  tenant: Pick<TenantContext, "orgId" | "tier" | "databaseBindingName">,
  bindings: Bindings,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const selected = tenantHyperdriveBinding(tenant, bindings);
  if (!selected) throw new Error("Tenant database route is not configured.");
  const result = await forTenant({ orgId: tenant.orgId, connectionString: selected.connectionString }, work);
  console.info("tenant database transaction completed", {
    tenant: tenantKey(tenant),
    binding: tenant.tier === "shared" ? "HYPERDRIVE" : tenant.databaseBindingName,
  });
  return result;
}

/** Resolve the configured connection by verified tenant routing metadata. */
export function tenantHyperdriveBinding<Bindings extends TenantBindings>(
  tenant: Pick<TenantContext, "tier" | "databaseBindingName">,
  bindings: Bindings,
): HyperdriveBinding | undefined {
  if (tenant.tier === "shared") {
    return bindings.HYPERDRIVE;
  }
  const name = tenant.databaseBindingName;
  if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) return undefined;
  const candidate: unknown = (bindings as Record<string, unknown>)[name];
  if (candidate && typeof candidate === "object" && "connectionString" in candidate &&
      typeof candidate.connectionString === "string") return candidate as HyperdriveBinding;
  return undefined;
}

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
    client.on("error", (error) => {
      // Log only a redacted message; the raw error can contain connection details.
      const detail = error instanceof Error ? error.message : String(error);
      const redacted = detail.replace(/((?:postgres(?:ql)?):\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@");
      console.error(`Tenant database connection reported an error: ${redacted}`);
    });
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
