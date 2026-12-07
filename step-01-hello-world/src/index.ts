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
      description:
        "Greet a person by name. Use this when the user asks for a greeting or introduction.",
      inputSchema: z.object({
        name: z.string().trim().min(1).describe("The name of the person to greet"),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The friendly greeting"),
      }),
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;

      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time. Optionally provide an IANA timezone; defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .refine(
            (timezone) => {
              try {
                new Intl.DateTimeFormat("en", { timeZone: timezone });
                return true;
              } catch {
                return false;
              }
            },
            { message: "Must be a valid IANA timezone" },
          )
          .optional()
          .describe("IANA timezone, such as America/New_York; defaults to UTC"),
      }),
      outputSchema: z.object({
        time: z.string().describe("The formatted current date and time"),
        timezone: z.string().describe("The timezone used to format the time"),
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
          structuredContent: { time, timezone: selectedTimezone },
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
