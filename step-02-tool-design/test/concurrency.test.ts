import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type Note = {
  id: string;
  title: string;
  content: string;
  createdAt: string;
  updatedAt: string;
};

type RpcResponse = {
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: { note?: Note };
  };
  error?: { message: string };
};

async function callTool(
  name: "create_note" | "get_note",
  arguments_: Record<string, string>,
  requestId: number,
): Promise<RpcResponse> {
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
        id: requestId,
        method: "tools/call",
        params: { name, arguments: arguments_ },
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

describe("stateless MCP request handling with KV notes", () => {
  it("keeps concurrent note writes separate and retrieves them on later requests", async () => {
    const inputs = Array.from({ length: 20 }, (_, index) => ({
      title: `Learner-${index + 1}`,
      content: `Private note ${index + 1}`,
    }));
    const created = await Promise.all(
      inputs.map((note, index) => callTool("create_note", note, index + 1)),
    );

    for (const [index, response] of created.entries()) {
      expect(response.error).toBeUndefined();
      expect(response.id).toBe(index + 1);
      expect(response.result?.structuredContent?.note).toMatchObject(inputs[index]);
    }

    const ids = created.map((response) => response.result?.structuredContent?.note?.id);
    expect(new Set(ids).size).toBe(inputs.length);

    const retrieved = await Promise.all(
      ids.map((id, index) => callTool("get_note", { id: id ?? "" }, index + 21)),
    );

    for (const [index, response] of retrieved.entries()) {
      expect(response.error).toBeUndefined();
      expect(response.result?.structuredContent?.note).toMatchObject(inputs[index]);
    }
  });
});
