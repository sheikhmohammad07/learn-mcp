import { randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { Client } from "pg";

function docker(args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `docker ${args[0]} failed`);
  }
  return result.stdout.trim();
}

async function waitForPostgres(connectionString: string) {
  const deadline = Date.now() + 45_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const client = new Client({ connectionString, connectionTimeoutMillis: 1_500 });
    client.on("error", () => undefined);
    try {
      await client.connect();
      await client.end();
      return;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
  }
  throw new Error(`Disposable Postgres did not become ready: ${String(lastError)}`);
}

async function main() {
  const container = `learn-mcp-test-${randomUUID().slice(0, 8)}`;
  const user = "bootcamp_test";
  const password = randomBytes(24).toString("hex");
  let started = false;
  try {
    docker([
      "run", "--detach", "--rm", "--name", container,
      "--env", "POSTGRES_DB=learn_mcp_test",
      "--env", `POSTGRES_USER=${user}`,
      "--env", `POSTGRES_PASSWORD=${password}`,
      "--publish", "127.0.0.1::5432",
      // The pgvector image is Postgres plus the vector extension, which the
      // step 8 migrations and retrieval tests need.
      "pgvector/pgvector:pg17",
    ]);
    started = true;
    const port = docker(["inspect", "--format", "{{(index (index .NetworkSettings.Ports \"5432/tcp\") 0).HostPort}}", container]);
    const connectionString = `postgresql://${user}:${password}@127.0.0.1:${port}/learn_mcp_test`;
    await waitForPostgres(connectionString);

    const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.database.config.ts"], {
      stdio: "inherit",
      env: { ...process.env, TEST_DATABASE_URL: connectionString },
    });
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
    if (exitCode !== 0) process.exitCode = exitCode;
  } finally {
    if (started) docker(["stop", container]);
  }
}

main().catch((error: unknown) => {
  console.error("Database integration test setup failed:", error);
  process.exitCode = 1;
});
