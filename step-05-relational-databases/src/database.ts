import { env } from "cloudflare:workers";
import type { Client as PgClient } from "pg";

export async function withDatabase<T>(
  work: (client: PgClient) => Promise<T>,
): Promise<T> {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", (error: Error) => {
    console.error("Postgres connection reported an error:", error.message);
  });

  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}
