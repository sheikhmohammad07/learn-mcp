import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readSetting } from "./database-config";

const bindingEnvName = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

async function main() {
  const connectionString = await readSetting(bindingEnvName);
  if (!connectionString || connectionString.includes("dev-host")) {
    throw new Error(`${bindingEnvName} must point to the step-06-dev branch in .migration.vars or the shell environment.`);
  }
  const wranglerEntrypoint = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  const child = spawn(process.execPath, [wranglerEntrypoint, "dev", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, [bindingEnvName]: connectionString },
  });
  child.once("error", () => {
    console.error("Could not start Wrangler dev.");
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

main().catch(() => {
  console.error("Local Hyperdrive configuration is missing or invalid. Set it in .migration.vars.");
  process.exitCode = 1;
});
