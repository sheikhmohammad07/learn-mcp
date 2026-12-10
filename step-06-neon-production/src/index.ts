import { env } from "cloudflare:workers";
import { createMcpHandler, getMcpAuthContext, type StatelessMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { auth, findMembership, issuer, resource } from "./auth";
import { handleMcpCors } from "./mcp-cors";
import { consentPage, selectCompanyPage, signInPage, ssoPage } from "./auth-pages";
import {
  companySSOSummaryResponse,
  registerSSOProviderResponse,
  type SSORegistrationDeps,
} from "./sso-registration";
import { listCompanyMembers, type TenantContext } from "./tenant-security";
import { forTenant } from "./tenant-db";
import { answerBusinessQuestion, businessQuestions, compareSalesDesigns, createOrder, createOrderInputSchema, describeSalesSchema, getSalesSummary, listOrders } from "./sales";

const rowSchema = z.record(z.string(), z.unknown());

function currentTenant(): TenantContext {
  const props = getMcpAuthContext()?.props;
  if (!props || typeof props.userId !== "string" || typeof props.orgId !== "string" || typeof props.role !== "string") {
    throw new Error("Authenticated company context is missing.");
  }
  return { userId: props.userId, orgId: props.orgId, role: props.role };
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function formatSchema(schema: { columns: Record<string, unknown>[]; constraints: Record<string, unknown>[] }): string {
  const tables = new Map<string, string[]>();
  for (const column of schema.columns) {
    const name = `${String(column.table_schema)}.${String(column.table_name)}`;
    const nullable = column.is_nullable === "NO" ? " NOT NULL" : " NULL";
    const entry = `${String(column.column_name)} ${String(column.data_type)}${nullable}`;
    tables.set(name, [...(tables.get(name) ?? []), entry]);
  }

  const tableLines = [...tables].map(([name, columns]) => `- ${name}: ${columns.join(", ")}`);
  const constraintLines = schema.constraints.map((constraint) =>
    `- ${String(constraint.table_schema)}.${String(constraint.table_name)}: ${String(constraint.constraint_type)} ${String(constraint.constraint_name)} — ${String(constraint.definition)}`,
  );
  return [
    "Sales schema columns (NOT NULL marks required values):",
    ...(tableLines.length ? tableLines : ["- No matching tables found."]),
    "Keys and constraints (definitions show the key columns and foreign-key targets, including org_id):",
    ...(constraintLines.length ? constraintLines : ["- No constraints found."]),
  ].join("\n");
}

function formatRows(rows: Record<string, unknown>[]): string {
  return rows.length ? JSON.stringify(rows, null, 2) : "No matching rows.";
}

async function databaseErrorResult(error: unknown) {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join(" ");
    return errorResult(`Invalid order. Correct the input and try again. ${issues}`);
  }
  if (error instanceof Error && error.message === "CUSTOMER_OR_PRODUCT_UNAVAILABLE") {
    return errorResult("The customer or a product was not found for this company.");
  }
  if (error instanceof RangeError) return errorResult(error.message);
  console.error("Sales database request failed.");
  return errorResult("The sales database could not complete this request. Check the database connection and try again.");
}

function createServer(): McpServer {
  const server = new McpServer(
    { name: "stockroom-step-06", version: "1.0.0" },
    { capabilities: {} },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description: "Show the shared sales tables, columns, and key constraints used by the signed-in company's sales data. Use this to explain the schema; it returns metadata only, never business rows.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ columns: z.array(rowSchema), constraints: z.array(rowSchema) }),
      annotations: { title: "Describe sales schema", readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      try {
        const tenant = currentTenant();
        const schema = await forTenant({ ...tenant, connectionString: env.HYPERDRIVE.connectionString }, describeSalesSchema);
        return {
          content: [{ type: "text", text: formatSchema(schema) }],
          structuredContent: schema,
        };
      } catch (error) {
        return databaseErrorResult(error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description: "Answer one named sales question using a reviewed, parameterized query for the signed-in company. Choose a question from the list; arbitrary SQL is never accepted.",
      inputSchema: z.object({
        question: z.enum(businessQuestions).describe("The sales metric or ranking to calculate"),
        year: z.number().int().min(2000).max(2100).default(2025).describe("Calendar year to query; defaults to 2025, which contains the sample sales"),
      }).strict(),
      outputSchema: z.object({ rows: z.array(rowSchema) }),
      annotations: { title: "Answer business question", readOnlyHint: true, destructiveHint: false },
    },
    async ({ question, year }) => {
      try {
        const tenant = currentTenant();
        const rows = await forTenant({ ...tenant, connectionString: env.HYPERDRIVE.connectionString }, (client) => answerBusinessQuestion(client, tenant.orgId, question, year));
        return {
          content: [{ type: "text", text: `${question} for ${year} (${rows.length} row${rows.length === 1 ? "" : "s"}):\n${formatRows(rows)}` }],
          structuredContent: { rows },
        };
      } catch (error) {
        return databaseErrorResult(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized sales",
      description: "Run one named sales question against the original flat import and the normalized tables for the signed-in company and a calendar year. Use this to check whether normalization preserved the answer; inspect the returned differences and anomalies when the two results disagree. Arbitrary SQL is never accepted.",
      inputSchema: z.object({
        question: z.enum(businessQuestions).describe("The single named sales question to run against both designs"),
        year: z.number().int().min(2000).max(2100).default(2025).describe("Calendar year to compare; defaults to 2025"),
      }).strict(),
      outputSchema: z.object({
        question: z.enum(businessQuestions),
        flat: z.array(rowSchema),
        normalized: z.array(rowSchema),
        differences: z.object({ flatOnly: z.array(rowSchema), normalizedOnly: z.array(rowSchema) }),
        matches: z.boolean(),
        anomalies: z.array(z.string()),
      }),
      annotations: { title: "Compare sales designs", readOnlyHint: true, destructiveHint: false },
    },
    async ({ question, year }) => {
      try {
        const tenant = currentTenant();
        const comparison = await forTenant({ ...tenant, connectionString: env.HYPERDRIVE.connectionString }, (client) => compareSalesDesigns(client, tenant.orgId, question, year));
        return {
          content: [{ type: "text", text: `${question} comparison for ${year}:\n${JSON.stringify(comparison, null, 2)}` }],
          structuredContent: comparison,
        };
      } catch (error) {
        return databaseErrorResult(error);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List company orders",
      description: "List this company's orders with optional half-open date range, customer, and product filters. Results use stable cursor pagination; continue with nextCursor until hasMore is false.",
      inputSchema: z.object({
        fromDate: z.iso.date().optional().describe("Include orders on or after this date"),
        toDate: z.iso.date().optional().describe("Exclude orders on or after this date"),
        customerId: z.string().regex(/^\d+$/).max(20).optional(),
        productId: z.string().regex(/^\d+$/).max(20).optional(),
        pageSize: z.number().int().min(1).max(100).default(25),
        cursor: z.string().min(1).max(512).optional(),
      }).strict().refine((value) => !value.fromDate || !value.toDate || value.fromDate < value.toDate, {
        message: "toDate must be later than fromDate.", path: ["toDate"],
      }),
      outputSchema: z.object({
        orders: z.array(rowSchema),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
        pageRevenue: z.string(),
      }),
      annotations: { title: "List company orders", readOnlyHint: true, destructiveHint: false },
    },
    async ({ fromDate, toDate, customerId, productId, pageSize, cursor }) => {
      try {
        const tenant = currentTenant();
        const result = await forTenant({ ...tenant, connectionString: env.HYPERDRIVE.connectionString }, (client) => listOrders(client, tenant.orgId, {
          fromDate, toDate, customerId, productId, limit: pageSize, cursor,
        }));
        return {
          content: [{
            type: "text",
            text: `Orders (${result.orders.length} on this page; page revenue ${result.pageRevenue}):\n${formatRows(result.orders)}\n\nPagination: hasMore=${result.hasMore}; nextCursor=${result.nextCursor ?? "none"}`,
          }],
          structuredContent: result,
        };
      } catch (error) {
        return databaseErrorResult(error);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize company sales",
      description: "Summarize this company's sales over a date range by month, product, or customer. The end date is exclusive; monthly totals reuse the monthly-revenue query, and each grouping is capped at 100 rows.",
      inputSchema: z.object({
        fromDate: z.iso.date(),
        toDate: z.iso.date(),
        groupBy: z.enum(["month", "product", "customer"]),
      }).strict().refine((value) => value.fromDate < value.toDate, {
        message: "toDate must be later than fromDate.", path: ["toDate"],
      }),
      outputSchema: z.object({ rows: z.array(rowSchema) }),
      annotations: { title: "Summarize company sales", readOnlyHint: true, destructiveHint: false },
    },
    async ({ fromDate, toDate, groupBy }) => {
      try {
        const tenant = currentTenant();
        const rows = await forTenant({ ...tenant, connectionString: env.HYPERDRIVE.connectionString }, (client) =>
          getSalesSummary(client, tenant.orgId, fromDate, toDate, groupBy));
        return {
          content: [{ type: "text", text: `${groupBy} sales from ${fromDate} to ${toDate}:\n${formatRows(rows)}` }],
          structuredContent: { rows },
        };
      } catch (error) {
        return databaseErrorResult(error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create a company order",
      description: "Create an order for a customer in the signed-in company. Product prices are read from the current catalog and copied to the order lines. The order and all lines commit together or not at all.",
      inputSchema: createOrderInputSchema,
      outputSchema: z.object({ orderId: z.string(), orderDate: z.string(), lineCount: z.number().int(), total: z.string() }),
      annotations: { title: "Create a company order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customerId, orderDate, items }) => {
      try {
        const tenant = currentTenant();
        const input = { customerId, orderDate: orderDate ?? new Date().toISOString().slice(0, 10), items };
        const result = await forTenant({ ...tenant, connectionString: env.HYPERDRIVE.connectionString }, (client) => createOrder(client, tenant.orgId, input));
        return {
          content: [{ type: "text", text: `Created order ${result.orderId} with ${result.lineCount} line(s), total ${result.total}.` }],
          structuredContent: result,
        };
      } catch (error) {
        return databaseErrorResult(error);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description: "List members of the signed-in company from the auth database. Available only to company admins.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(50) }).strict(),
      outputSchema: z.object({ members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })) }),
      annotations: { title: "List company members", readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit }) => {
      const tenant = currentTenant();
      if (tenant.role !== "admin") {
        return errorResult("Forbidden: only a company admin may list company members.");
      }
      const result = await listCompanyMembers(env.AUTH_DB, tenant, limit);
      if (result.isError) return result;
      return {
        content: [{ type: "text", text: `Company members (${result.members.length}):\n${JSON.stringify(result.members, null, 2)}` }],
        structuredContent: { members: result.members },
      };
    },
  );

  return server;
}

function makeMcpHandler(tenant?: TenantContext): StatelessMcpHandler {
  let requestHandler: StatelessMcpHandler;
  requestHandler = createMcpHandler(() => createServer(), {
    route: "/mcp",
    legacy: "reject",
    corsOptions: { exposeHeaders: "mcp-session-id, WWW-Authenticate" },
    allowedOriginHostnames: ["claude.ai", "chatgpt.com", "localhost", "127.0.0.1", "[::1]", new URL(issuer).hostname],
    ...(tenant ? { authContext: { props: tenant } } : {}),
  });
  return requestHandler;
}

const authenticatedMcpHandler = requireMcpAuth(
  auth,
  async (request, claims) => {
    const userId = claims.sub;
    const orgId = claims.org_id;
    if (typeof userId !== "string" || typeof orgId !== "string") {
      return Response.json({ error: "The access token has no user or company identity." }, { status: 403 });
    }

    const membership = await findMembership(userId, orgId);
    if (!membership) {
      return Response.json({ error: "This user is no longer a member of the selected company." }, { status: 403 });
    }

    const token = (request.headers.get("authorization") ?? "").slice("Bearer ".length);
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
    const tenant = { userId, orgId, role: membership.role };
    const handler = makeMcpHandler(tenant);
    return handler.fetch(request, {
      authInfo: {
        token,
        clientId: typeof claims.client_id === "string" ? claims.client_id : "mcp-client",
        scopes,
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
        resource: new URL(resource),
        extra: { props: tenant },
      },
    });
  },
  { issuer, resource, requiredScopes: ["mcp:tools"] },
);

const protectedMcpHandler = (request: Request): Promise<Response> =>
  handleMcpCors(request, new URL(issuer).hostname, authenticatedMcpHandler);

const ssoRegistrationDeps: SSORegistrationDeps = {
  database: env.AUTH_DB,
  spEntityId: new URL("/api/auth/sso/saml2/sp", issuer).toString(),
  getSession: async (headers) => {
    const result = await auth.api.getSession({ headers });
    if (!result || !result.session || !result.user) return null;
    return {
      user: { id: result.user.id },
      session: { activeOrganizationId: result.session.activeOrganizationId ?? null },
    };
  },
  registerProvider: (input) => auth.api.registerSSOProvider(input),
};

export default {
  fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/mcp") return protectedMcpHandler(request);
    if (request.method === "GET" && path === "/sign-in") return Promise.resolve(signInPage());
    if (request.method === "GET" && path === "/consent") return Promise.resolve(consentPage());
    if (request.method === "GET" && path === "/select-company") return Promise.resolve(selectCompanyPage());
    if (request.method === "GET" && path === "/sso") return Promise.resolve(ssoPage());
    if (request.method === "GET" && path === "/sso/company") return companySSOSummaryResponse(ssoRegistrationDeps, request);
    if (request.method === "POST" && path === "/sso/register") return registerSSOProviderResponse(ssoRegistrationDeps, request);
    return auth.handler(request);
  },
} satisfies ExportedHandler<Env>;
