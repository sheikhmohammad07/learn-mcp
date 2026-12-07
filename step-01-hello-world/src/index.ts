import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting for the supplied name.",
      inputSchema: z.object({
        name: z.string().min(1).describe("The person to greet"),
      }),
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Welcome to Stockroom.` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current time in an optional IANA timezone. Defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .optional()
          .describe("An IANA timezone such as America/New_York; defaults to UTC"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const selectedTimezone = timezone ?? "UTC";

      try {
        const time = new Intl.DateTimeFormat("en", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: selectedTimezone,
        }).format(new Date());

        return {
          content: [{ type: "text", text: time }],
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone: ${selectedTimezone}`,
            },
          ],
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname !== "/mcp") {
      return Promise.resolve(new Response("Not found", { status: 404 }));
    }

    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
