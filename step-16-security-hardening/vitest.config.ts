import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Read cloudflare.config.ts, so tests run with the same bindings as dev and deploy.
      config: true,
      // No test may reach Cloudflare or ask for a login. EMBEDDINGS=test makes
      // createEmbedder pick the deterministic offline embedder, so the AI
      // binding is never called.
      remoteBindings: false,
      miniflare: { bindings: { EMBEDDINGS: "test" } },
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
