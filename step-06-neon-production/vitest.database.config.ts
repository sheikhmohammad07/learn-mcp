import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.dbtest.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
