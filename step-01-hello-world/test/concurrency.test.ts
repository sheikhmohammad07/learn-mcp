import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type RpcResponse = {
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: { greeting?: string };
  };
  error?: { message: string };
};

async function callGreet(name: string, id: number): Promise<RpcResponse> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        Host: "localhost",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "greet",
          arguments: { name },
        },
      }),
    }),
  );

  const body = await response.text();
  const eventData = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  const jsonBody = eventData.length > 0 ? eventData.at(-1) : body;

  if (!response.ok || !jsonBody) {
    throw new Error(`tools/call failed with HTTP ${response.status}: ${body}`);
  }

  return JSON.parse(jsonBody) as RpcResponse;
}

describe("stateless MCP request handling", () => {
  it("keeps 20 concurrent greet responses matched to their names", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Learner-${index + 1}`);
    const responses = await Promise.all(
      names.map((name, index) => callGreet(name, index + 1)),
    );

    for (const [index, response] of responses.entries()) {
      const expectedGreeting = `Hello, ${names[index]}! Welcome to Stockroom.`;

      expect(response.error).toBeUndefined();
      expect(response.id).toBe(index + 1);
      expect(response.result?.structuredContent?.greeting).toBe(expectedGreeting);
      expect(response.result?.content).toContainEqual({
        type: "text",
        text: expectedGreeting,
      });
    }
  });
});
