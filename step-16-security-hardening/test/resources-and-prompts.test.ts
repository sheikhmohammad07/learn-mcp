import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("OAuth-protected MCP entry point", () => {
  // This request reaches Better Auth's discovery path, which waits on a fixed
  // timeout before it answers 401, so it needs longer than Vitest's default.
  it("rejects an unauthenticated MCP request with OAuth discovery guidance", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
  }, 60_000);

  it.each(["/sign-in", "/consent", "/select-company", "/sso", "/accept-invitation"])("serves the %s page without caching it", async (path) => {
    const response = await exports.default.fetch(new Request("http://localhost" + path));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});
