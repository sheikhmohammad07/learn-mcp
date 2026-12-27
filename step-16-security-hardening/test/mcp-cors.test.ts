import { describe, expect, it } from "vitest";
import { handleMcpCors } from "../src/mcp-cors";

describe("MCP resource CORS", () => {
  it("answers preflight before auth and allows the bearer request headers", async () => {
    let reachedAuth = false;
    const response = await handleMcpCors(
      new Request("https://stockroom.example/mcp", {
        method: "OPTIONS",
        headers: { origin: "https://chatgpt.com" },
      }),
      "stockroom.example",
      async () => {
        reachedAuth = true;
        return new Response(null, { status: 401 });
      },
    );

    expect(reachedAuth).toBe(false);
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://chatgpt.com");
    expect(response.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("exposes the protected-resource challenge on an unauthenticated response", async () => {
    const response = await handleMcpCors(
      new Request("https://stockroom.example/mcp", {
        headers: { origin: "https://claude.ai" },
      }),
      "stockroom.example",
      async () => new Response("Unauthorized", {
        status: 401,
        headers: { "www-authenticate": 'Bearer resource_metadata="https://stockroom.example/.well-known/oauth-protected-resource"' },
      }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("rejects unapproved or insecure browser origins", async () => {
    for (const origin of ["https://attacker.example", "http://chatgpt.com", "null"]) {
      const response = await handleMcpCors(
        new Request("https://stockroom.example/mcp", { headers: { origin } }),
        "stockroom.example",
        async () => new Response("unexpected"),
      );
      expect(response.status, origin).toBe(403);
      expect(response.headers.has("access-control-allow-origin"), origin).toBe(false);
    }
  });

  it("keeps same-origin and non-browser MCP calls available", async () => {
    for (const headers of [{ origin: "https://stockroom.example" }, {}]) {
      const response = await handleMcpCors(
        new Request("https://stockroom.example/mcp", { headers }),
        "stockroom.example",
        async () => new Response("ok"),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe(headers.origin ?? "*");
    }
  });
});
