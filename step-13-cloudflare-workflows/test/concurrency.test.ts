import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("protected server routing", () => {
  it("keeps OAuth endpoints available while protecting MCP", async () => {
    const protectedResponse = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: {} } }),
      }),
    );
    expect(protectedResponse.status).toBe(401);
    expect(protectedResponse.headers.get("www-authenticate")).toContain("resource_metadata");

    const signIn = await exports.default.fetch(new Request("http://localhost/sign-in"));
    expect(signIn.status).toBe(200);
    expect(await signIn.text()).toContain("Create a Stockroom account");
  }, 30_000);
});
