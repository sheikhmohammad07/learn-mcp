import { describe, expect, it } from "vitest";
import { widgetHtml } from "../.generated/widget-html";

describe("MCP App widget assets", () => {
  it("builds each widget as self-contained HTML", () => {
    for (const [name, html] of Object.entries(widgetHtml)) {
      expect(html, name).toMatch(/^<!doctype html>/i);
      expect(html, name).toMatch(/<script\b[^>]*>.*<\/script>/is);
      expect(html, name).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
      expect(html, name).not.toMatch(/<link\b[^>]*\bhref\s*=/i);
    }
    expect(Object.keys(widgetHtml).sort()).toEqual(["order-form", "orders-table", "sales-chart", "task-status"]);
  });
});
