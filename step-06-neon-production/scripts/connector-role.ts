import type { Client } from "pg";

export const connectorRoleName = "stockroom_step_06_connector";

export async function configureConnectorLogin(client: Client, password?: string): Promise<void> {
  const role = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [connectorRoleName]);
  if (role.rowCount !== 1) return;
  if (!password || password.length < 32) {
    throw new Error("CONNECTOR_DATABASE_PASSWORD must contain at least 32 characters once the connector role exists.");
  }
  const statement = await client.query<{ sql: string }>(
    "SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS sql",
    [connectorRoleName, password],
  );
  await client.query(statement.rows[0].sql);
}
