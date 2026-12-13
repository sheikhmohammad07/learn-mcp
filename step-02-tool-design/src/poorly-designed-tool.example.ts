import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Example only: src/index.ts does not import or register this tool.
export function registerPoorlyDesignedNoteTool(server: McpServer): void {
  server.registerTool(
    "note",
    {
      inputSchema: z
        .object({
          action: z.string().optional(),
          id: z.string().optional(),
          title: z.string().optional(),
          content: z.string().optional(),
        })
        .strict(),
    },
    async ({ action, id, title, content }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({ action, id, title, content }),
        },
      ],
    }),
  );
}
