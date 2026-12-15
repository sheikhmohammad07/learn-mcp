import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { createWidgetConfig, widgetNames } from "../vite.widgets.config";

const stepRoot = fileURLToPath(new URL("../", import.meta.url));
const generatedRoot = resolve(stepRoot, ".generated");

async function main(): Promise<void> {
  const assets: Record<string, string> = {};

  for (const name of widgetNames) {
    await build(createWidgetConfig(name));
    const htmlPath = resolve(generatedRoot, "widgets", name, "index.html");
    const html = await readFile(htmlPath, "utf8");
    if (/<script\b[^>]*\bsrc\s*=/i.test(html) || /<link\b[^>]*\bhref\s*=/i.test(html)) {
      throw new Error(`${name} did not bundle into self-contained HTML. Remove external scripts and stylesheets.`);
    }
    assets[name] = html;
  }

  await mkdir(generatedRoot, { recursive: true });
  const source = `export const widgetHtml = ${JSON.stringify(assets)} as const;\n`;
  await writeFile(resolve(generatedRoot, "widget-html.ts"), source, "utf8");
  console.log(`Built ${widgetNames.length} self-contained MCP App widgets.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Widget build failed.");
  process.exitCode = 1;
});
