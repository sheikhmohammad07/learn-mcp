import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type Note = {
  id: string;
  title: string;
  content: string;
  tag?: string;
  createdAt: string;
  updatedAt: string;
};

type RpcResponse = {
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: {
      note?: Note;
      notes?: Array<{ id: string; tag?: string }>;
      nextCursor?: string | null;
    };
    resources?: Array<{ uri: string; name: string }>;
    resourceTemplates?: Array<{ uriTemplate: string }>;
    prompts?: Array<{ name: string }>;
    contents?: Array<{ uri: string; text?: string }>;
    messages?: Array<{ role: string; content: { type: string; text?: string } }>;
  };
  error?: { code: number; message: string };
};

type StreamMessage = { method?: string };

const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "step-03-tests", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function createSseReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";

  return {
    async next(): Promise<StreamMessage> {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = block
            .split(/\r?\n/)
            .find((line) => line.startsWith("data:"))
            ?.slice("data:".length)
            .trim();
          if (data) return JSON.parse(data) as StreamMessage;
          continue;
        }

        const read = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error("Timed out waiting for an MCP stream message")), 3_000);
          }),
        ]);
        if (read.done) throw new Error("MCP subscription stream closed unexpectedly");
        buffer += decoder.decode(read.value, { stream: true });
      }
      throw new Error("Timed out waiting for an MCP stream message");
    },
  };
}

async function callMcp(
  method: string,
  params: Record<string, unknown>,
  requestId: number,
): Promise<RpcResponse> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        Host: "localhost",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method,
        params: { ...params, _meta: requestMeta },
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
    throw new Error("MCP request failed with HTTP " + response.status + ": " + body);
  }

  return JSON.parse(jsonBody) as RpcResponse;
}

async function callTool(
  name: string,
  arguments_: Record<string, string | number>,
  requestId: number,
): Promise<RpcResponse> {
  return callMcp("tools/call", { name, arguments: arguments_ }, requestId);
}

describe("notes as MCP resources and prompts", () => {
  it("lists each note resource and reads its text through the URI template", async () => {
    const created = await callTool(
      "create_note",
      {
        title: "Resource test note",
        content: "The retailer needs a renewal quote on Friday.",
        tag: " Renewal ",
      },
      101,
    );
    const note = created.result?.structuredContent?.note;

    expect(created.error).toBeUndefined();
    expect(note).toMatchObject({ title: "Resource test note", tag: "renewal" });
    if (!note) throw new Error("create_note did not return a note");

    const listed = await callMcp("resources/list", {}, 102);
    expect(listed.error).toBeUndefined();
    expect(listed.result?.resources).toContainEqual(
      expect.objectContaining({ uri: "note://" + note.id, name: "Note: Resource test note" }),
    );

    const templates = await callMcp("resources/templates/list", {}, 103);
    expect(templates.result?.resourceTemplates).toContainEqual(
      expect.objectContaining({ uriTemplate: "note://{id}" }),
    );

    const read = await callMcp("resources/read", { uri: "note://" + note.id }, 104);
    expect(read.error).toBeUndefined();
    expect(read.result?.contents?.[0]).toMatchObject({
      uri: "note://" + note.id,
      text: "Title: Resource test note\nTag: renewal\n\nThe retailer needs a renewal quote on Friday.",
    });

    const missing = await callMcp("resources/read", { uri: "note://not-a-uuid" }, 105);
    expect(missing.error?.code).toBe(-32602);
  });

  it("filters note summaries by a normalized tag and builds the matching prompt", async () => {
    const listed = await callTool("list_notes", { tag: " RENEWAL ", limit: 100 }, 201);
    const notes = listed.result?.structuredContent?.notes ?? [];
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every((note) => note.tag === "renewal")).toBe(true);

    const promptList = await callMcp("prompts/list", {}, 202);
    expect(promptList.result?.prompts).toContainEqual(expect.objectContaining({ name: "summarize_notes" }));

    const prompt = await callMcp(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: " RENEWAL " } },
      203,
    );
    expect(prompt.error).toBeUndefined();
    expect(prompt.result?.messages?.[0]?.content.text).toContain("tagged “renewal”");
    expect(prompt.result?.messages?.[0]?.content.text).toContain("note:// resources");
    expect(prompt.result?.messages?.[0]?.content.text).toContain("list_notes");
    expect(prompt.result?.messages?.[0]?.content.text).toContain("get_note");

    const allNotesPrompt = await callMcp("prompts/get", { name: "summarize_notes", arguments: {} }, 204);
    expect(allNotesPrompt.result?.messages?.[0]?.content.text).toContain("Consider notes across all tags.");
  });

  it("notifies a listener on the same handler when a note is created or deleted", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json",
          Host: "localhost",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 301,
          method: "subscriptions/listen",
          params: {
            _meta: requestMeta,
            notifications: { resourcesListChanged: true },
          },
        }),
      }),
    );
    expect(response.ok).toBe(true);
    if (!response.body) throw new Error("MCP listener did not return a stream");

    const reader = response.body.getReader();
    const stream = createSseReader(reader);
    try {
      expect((await stream.next()).method).toBe("notifications/subscriptions/acknowledged");

      const created = await callTool(
        "create_note",
        { title: "Notification test note", content: "This note checks list changes." },
        302,
      );
      const id = created.result?.structuredContent?.note?.id;
      expect(id).toBeDefined();
      expect((await stream.next()).method).toBe("notifications/resources/list_changed");

      const deleted = await callTool("delete_note", { id: id ?? "" }, 303);
      expect(deleted.error).toBeUndefined();
      expect((await stream.next()).method).toBe("notifications/resources/list_changed");
    } finally {
      await reader.cancel();
    }
  });
});
