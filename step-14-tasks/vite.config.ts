import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  // Wrangler's config had this alias; zod/v4 imports resolve to the zod package.
  resolve: {
    alias: {
      "zod/v4": "zod",
    },
  },
});
