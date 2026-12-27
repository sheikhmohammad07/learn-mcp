import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { viteSingleFile } from "vite-plugin-singlefile";
import type { InlineConfig } from "vite";

export const widgetNames = ["orders-table", "sales-chart", "order-form", "task-status"] as const;
export type WidgetName = (typeof widgetNames)[number];

const stepRoot = fileURLToPath(new URL(".", import.meta.url));

export function createWidgetConfig(name: WidgetName): InlineConfig {
  const widgetRoot = resolve(stepRoot, "widgets", name);

  return {
    configFile: false,
    root: widgetRoot,
    plugins: [react(), viteSingleFile()],
    base: "./",
    build: {
      outDir: resolve(stepRoot, ".generated", "widgets", name),
      emptyOutDir: true,
      rollupOptions: { input: resolve(widgetRoot, "index.html") },
    },
  };
}
