import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/**/*.dbtest.ts"],
    // Each test file boots Workerd; serial isolates avoid runtime startup timeouts.
    maxWorkers: 1,
    // The first request in each file pays for bundling and starting the
    // Worker, which is slower than Vitest's 5s default.
    testTimeout: 20000,
  },
});
