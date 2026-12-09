import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const noteIdSchema = z
  .string()
  .uuid("id must be a note UUID returned by create_note or list_notes.")
  .describe("The UUID returned when the note was created or listed");

const noteSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1).max(120),
  content: z.string().min(1).max(10_000),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

const noteSummarySchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1).max(120),
  updatedAt: z.string().datetime(),
});

type Note = z.infer<typeof noteSchema>;

const noteKey = (id: string): string => `note:${id}`;

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function missingNoteResult(id: string) {
  return errorResult(
    `No saved note with ID ${id} was found. Call list_notes to see available IDs; if the note was just created, retry shortly because KV updates may take time to appear everywhere.`,
  );
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-step-02",
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved notes as short summaries. Use when the user asks what notes are saved or wants to find a note; pass the returned cursor to continue a longer list. Use get_note for a note's full contents.",
      inputSchema: z
        .object({
          limit: z
            .number()
            .int("limit must be a whole number.")
            .min(1, "limit must be at least 1.")
            .max(100, "limit cannot exceed 100.")
            .default(20)
            .describe("Maximum summaries to return; defaults to 20 and cannot exceed 100"),
          cursor: z
            .string()
            .min(1, "cursor cannot be empty.")
            .max(2_000, "cursor is too long; call list_notes without a cursor to start over.")
            .optional()
            .describe("Cursor from the previous list_notes result; omit to start at the first page"),
        })
        .strict(),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        nextCursor: z.string().nullable(),
      }),
      annotations: { title: "List notes", readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit, cursor }) => {
      const page = await env.NOTES.list<{ title: string; updatedAt: string }>({
        prefix: "note:",
        limit,
        cursor,
      });
      const notes = page.keys.map((key) => ({
        id: key.name.slice("note:".length),
        title: key.metadata?.title ?? "Untitled note",
        updatedAt: key.metadata?.updatedAt ?? "1970-01-01T00:00:00.000Z",
      }));
      const nextCursor = page.list_complete ? null : (page.cursor ?? null);
      const summary = notes.length
        ? notes
            .map((note) => `- ${note.title} (ID: ${note.id}; updated: ${note.updatedAt})`)
            .join("\n")
        : "No saved notes were found.";

      return {
        content: [
          {
            type: "text",
            text: `Found ${notes.length} saved note${notes.length === 1 ? "" : "s"}:\n${summary}${nextCursor ? "\nMore notes are available; use the returned cursor to continue." : ""}`,
          },
        ],
        structuredContent: { notes, nextCursor },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Get the full title and contents of one saved note. Use when the user asks to read a specific note and has its UUID; use list_notes first when they have not identified the note.",
      inputSchema: z.object({ id: noteIdSchema }).strict(),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { title: "Get note", readOnlyHint: true, destructiveHint: false },
    },
    async ({ id }) => {
      const stored = await env.NOTES.get(noteKey(id));
      if (stored === null) {
        return missingNoteResult(id);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(stored);
      } catch {
        return errorResult(`Note ${id} could not be read because its stored data is invalid.`);
      }

      const result = noteSchema.safeParse(parsed);
      if (!result.success) {
        return errorResult(`Note ${id} could not be read because its stored data is invalid.`);
      }

      return {
        content: [
          {
            type: "text",
            text: `Note: ${result.data.title}\nID: ${result.data.id}\nUpdated: ${result.data.updatedAt}\n\n${result.data.content}`,
          },
        ],
        structuredContent: { note: result.data },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Save a new note with a title and contents. Use when the user asks to remember, save, or write down information as a note; returns the new note UUID for later retrieval or deletion.",
      inputSchema: z
        .object({
          title: z
            .string()
            .trim()
            .min(1, "title must contain at least one non-space character.")
            .max(120, "title cannot be longer than 120 characters.")
            .describe("Short note title, 1 to 120 characters"),
          content: z
            .string()
            .max(10_000, "content cannot be longer than 10,000 characters.")
            .refine((value) => value.trim().length > 0, "content must contain at least one non-space character.")
            .describe("Note contents, 1 to 10,000 characters"),
        })
        .strict(),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { title: "Create note", readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, content }) => {
      const now = new Date().toISOString();
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        content,
        createdAt: now,
        updatedAt: now,
      };

      await env.NOTES.put(noteKey(note.id), JSON.stringify(note), {
        metadata: { title: note.title, updatedAt: note.updatedAt },
      });

      return {
        content: [{ type: "text", text: `Saved note “${note.title}” with ID ${note.id}.` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete one saved note. Use when the user explicitly asks to remove a specific note and provides its UUID; use list_notes first when they have not identified the note.",
      inputSchema: z.object({ id: noteIdSchema }).strict(),
      outputSchema: z.object({ deletedId: z.string().uuid() }),
      annotations: { title: "Delete note", readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      const key = noteKey(id);
      const existing = await env.NOTES.get(key);
      if (existing === null) {
        return missingNoteResult(id);
      }

      await env.NOTES.delete(key);
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { deletedId: id },
      };
    },
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname !== "/mcp") {
      return Promise.resolve(new Response("Not found", { status: 404 }));
    }

    return handler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
