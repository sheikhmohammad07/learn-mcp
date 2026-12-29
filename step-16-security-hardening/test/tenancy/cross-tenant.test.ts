import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { makeMcpHandler } from "../../src/index";
import type { CompanyPlaybookLoader } from "../../src/skills";
import type { CompanyPlaybook } from "../../src/company-playbook";
import { getCompanySettings } from "../../src/company-settings";
import { businessQuestions, createOrder, listOrders } from "../../src/sales";
import { resolveTenantContext, tenantKey, type TenantContext } from "../../src/tenant";
import { forTenant, tenantHyperdriveBinding } from "../../src/tenant-db";
import { toolInputSchemas } from "../../src/tool-input-schemas";

const companyA: TenantContext = Object.freeze({
  orgId: "company-a-shared",
  userId: "user-a",
  role: "admin",
  tier: "shared",
  databaseBindingName: null,
});
const companyB: TenantContext = Object.freeze({
  orgId: "company-b-enterprise",
  userId: "user-b",
  role: "admin",
  tier: "enterprise",
  databaseBindingName: "HYPERDRIVE_ENTERPRISE_STOCKROOM",
});

type TestRow = { org_id: string; order_id: string; order_date: string; customer_id: string; customer_name: string; item_count: number; total: string };

// The playbook is loaded when a skill is listed, so the tests must supply a
// loader: the real one reads Neon, which does not exist in this environment.
const staticPlaybookLoader: CompanyPlaybookLoader = async () => ({
  playbook: { monthlySalesTarget: 0, productTerms: "", signOffSteps: [] },
  currency: "USD",
});

// Include an adversarial company-B row in the shared fixture as well as in its
// dedicated fixture, so the shared RLS check has a foreign row to hide.
const sharedRows: TestRow[] = [
  { org_id: companyA.orgId, order_id: "100", order_date: "2026-01-02", customer_id: "10", customer_name: "A customer", item_count: 1, total: "12.00" },
  { org_id: companyB.orgId, order_id: "200", order_date: "2026-01-03", customer_id: "20", customer_name: "B secret customer", item_count: 1, total: "999.00" },
];
const dedicatedRows: TestRow[] = [sharedRows[1]!];

type SkillEntry = {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: Array<{ uri: string; digest: string; size: number }>;
};

function rlsClient(rows: TestRow[]) {
  let currentTenant: string | null = null;
  const seen: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      seen.push({ sql, values });
      if (sql.includes("set_config('app.tenant_id'")) {
        currentTenant = String(values[0]);
        return { rows: [{ set_config: currentTenant }], rowCount: 1 };
      }
      if (/^\s*select/i.test(sql) && /\bfrom\s+orders\b/i.test(sql)) {
        // Model the forced USING policy independently of any query WHERE.
        let visible = rows.filter((row) => currentTenant !== null && row.org_id === currentTenant);
        if (/\bwhere\s+order_id\s*=\s*\$1/i.test(sql)) {
          visible = visible.filter((row) => row.order_id === String(values[0]));
        }
        return { rows: visible, rowCount: visible.length };
      }
      if (/^\s*select\s+1\s+from\s+customers/i.test(sql) || /^\s*select\s+customer_name\s+from\s+customers/i.test(sql)) {
        const visible = rows.find((row) => row.org_id === currentTenant && row.customer_id === String(values[1]));
        return visible
          ? { rows: [{ customer_name: visible.customer_name }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    async connect() {},
    async end() {},
  };
  return { client: client as never, seen };
}

function membershipDb(memberships: Map<string, string>) {
  return {
    prepare() {
      return {
        bind(userId: string, orgId: string) {
          return { first: async () => {
            const role = memberships.get(userId + ":" + orgId);
            if (!role) return null;
            const enterprise = orgId === companyB.orgId;
            return { role, tier: enterprise ? "enterprise" : "shared", databaseBindingName: enterprise ? companyB.databaseBindingName : null };
          } };
        },
      };
    },
  } as unknown as D1Database;
}

async function callMcp(
  method: string,
  params: Record<string, unknown> = {},
  tenant: TenantContext = companyA,
  playbookLoader: CompanyPlaybookLoader = staticPlaybookLoader,
) {
  const handler = makeMcpHandler(tenant, playbookLoader);
  const response = await handler.fetch(new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "localhost",
      "mcp-method": method,
      "mcp-protocol-version": "2026-07-28",
      ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }), {
    authInfo: {
      token: "tenancy-test-token",
      clientId: "tenancy-test",
      scopes: ["mcp:tools", "stockroom:read", "stockroom:write", "stockroom:admin"],
      resource: new URL("http://localhost/mcp"),
      extra: { props: tenant },
    },
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = dataLine ? dataLine.slice("data:".length).trim() : text;
  return { response, text, payload: JSON.parse(payload) as {
    result?: {
      resources?: unknown[];
      prompts?: unknown[];
      contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
      resultType?: string;
      ttlMs?: number;
      cacheScope?: string;
      skills?: SkillEntry[];
      skill?: SkillEntry;
      tools?: Array<{
        name: string;
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
        _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
      }>;
    };
    error?: { code?: number; message?: string };
  } };
}

describe("Step 15 cross-tenant matrix", () => {
  it("declares the Skills extension and resource support to clients", async () => {
    const discovery = await callMcp("server/discover");
    expect(discovery.text).toContain("io.modelcontextprotocol/skills");
    expect(discovery.text).toContain("resources");
  });

  it("lists shared and tenant skills with private, content-bound entries", async () => {
    const companyAPlaybook: CompanyPlaybook = {
      monthlySalesTarget: 12000,
      productTerms: "Company A confidential terms",
      signOffSteps: ["Sales lead reviews the result"],
    };
    const loader: CompanyPlaybookLoader = async (tenant) => ({
      playbook: tenant.orgId === companyA.orgId
        ? companyAPlaybook
        : { monthlySalesTarget: 90000, productTerms: "Company B secret terms", signOffSteps: ["Company B approval"] },
      currency: tenant.orgId === companyA.orgId ? "USD" : "EUR",
    });

    const listed = await callMcp("skills/list", {}, companyA, loader);
    const skills = listed.payload.result?.skills ?? [];
    expect(listed.payload.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(skills.map((skill) => skill.frontmatter.name).sort()).toEqual(["company-playbook", "monthly-sales-review"]);

    const sharedSkill = skills.find((skill) => skill.frontmatter.name === "monthly-sales-review");
    const playbookSkill = skills.find((skill) => skill.frontmatter.name === "company-playbook");
    expect(sharedSkill?.uri).toBe("skill://monthly-sales-review/SKILL.md");
    expect(playbookSkill?.uri).toContain(`/${companyA.orgId}/company-playbook/SKILL.md`);
    expect(JSON.stringify(skills)).not.toContain("Company A confidential terms");

    const get = await callMcp("skills/get", { uri: playbookSkill!.uri }, companyA, loader);
    expect(get.payload.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(get.payload.result?.skill?.resources).toEqual(playbookSkill?.resources);
    const manifestFile = playbookSkill!.resources[0]!;
    const read = await callMcp("resources/read", { uri: manifestFile.uri }, companyA, loader);
    expect(read.payload.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    const content = read.payload.result?.contents?.[0]?.text ?? "";
    const digest = `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
    expect(read.payload.result?.contents?.[0]?.mimeType).toBe("text/markdown");
    expect(manifestFile.digest).toBe(digest);
    expect(manifestFile.size).toBe(Buffer.byteLength(content, "utf8"));
    expect(content).toContain("Company A confidential terms");
    expect(content).not.toContain("Company B secret terms");
  });

  it("refuses guessed company skill URIs and changes the digest when company data changes", async () => {
    let companyAPlaybook: CompanyPlaybook = {
      monthlySalesTarget: 12000,
      productTerms: "Initial A terms",
      signOffSteps: [],
    };
    const loader: CompanyPlaybookLoader = async (tenant) => ({
      playbook: tenant.orgId === companyA.orgId
        ? companyAPlaybook
        : { monthlySalesTarget: 90000, productTerms: "Company B secret terms", signOffSteps: [] },
      currency: "USD",
    });
    const companyBList = await callMcp("skills/list", {}, companyB, loader);
    const companyAList = await callMcp("skills/list", {}, companyA, loader);
    const companyBPlaybook = companyBList.payload.result?.skills?.find((skill) => skill.frontmatter.name === "company-playbook");
    const companyAPlaybookSkill = companyAList.payload.result?.skills?.find((skill) => skill.frontmatter.name === "company-playbook");
    const companyBUri = companyBPlaybook?.uri;
    expect(companyBUri).toBeDefined();
    expect(companyBList.payload.result?.skills?.some((skill) => skill.uri.includes(companyA.orgId))).toBe(false);
    expect(companyAPlaybookSkill?.uri).toContain(`/${companyA.orgId}/`);
    expect(companyAPlaybookSkill?.uri).not.toContain(companyB.orgId);

    const get = await callMcp("skills/get", { uri: companyBUri }, companyA, loader);
    expect(get.payload.error?.code).toBe(-32602);
    expect(get.text).not.toContain("Company B secret terms");

    const companyBFileUri = companyBPlaybook?.resources[0]?.uri;
    expect(companyBFileUri).toBeDefined();
    const read = await callMcp("resources/read", { uri: companyBFileUri }, companyA, loader);
    expect(read.payload.error?.code).toBe(-32602);
    expect(read.text).not.toContain("Company B secret terms");

    const before = await callMcp("skills/list", {}, companyA, loader);
    const beforeDigest = before.payload.result?.skills?.find((skill) => skill.frontmatter.name === "company-playbook")?.resources[0]?.digest;
    companyAPlaybook = { ...companyAPlaybook, productTerms: "Updated A terms" };
    const after = await callMcp("skills/list", {}, companyA, loader);
    const afterDigest = after.payload.result?.skills?.find((skill) => skill.frontmatter.name === "company-playbook")?.resources[0]?.digest;
    expect(afterDigest).not.toBe(beforeDigest);
  });

  it("keeps company playbook updates admin-only and rejects tenant IDs in its input", async () => {
    const schema = toolInputSchemas.update_company_playbook;
    expect(schema.safeParse({
      monthlySalesTarget: 1000,
      productTerms: "Net 30",
      signOffSteps: ["Finance review"],
      org_id: companyB.orgId,
    }).success).toBe(false);

    const member: TenantContext = { ...companyA, role: "member" };
    const result = await callMcp("tools/call", {
      name: "update_company_playbook",
      arguments: { monthlySalesTarget: 1000, productTerms: "Net 30", signOffSteps: ["Finance review"] },
    }, member, async () => ({
      playbook: { monthlySalesTarget: 0, productTerms: "", signOffSteps: [] },
      currency: "USD",
    }));
    expect(result.payload.result?.isError).toBe(true);
    expect(result.payload.result?.content?.[0]?.text).toMatch(/Forbidden \(403\)/);
  });

  it("routes the shared and enterprise companies to separate bindings", () => {
    const shared = { connectionString: "mock://shared" };
    const dedicated = { connectionString: "mock://dedicated-b" };
    const bindings = { HYPERDRIVE: shared, HYPERDRIVE_ENTERPRISE_STOCKROOM: dedicated };
    expect(tenantHyperdriveBinding(companyA, bindings)).toBe(shared);
    expect(tenantHyperdriveBinding(companyB, bindings)).toBe(dedicated);
  });

  it("blocks a guessed order ID and a query with its WHERE clause removed under RLS", async () => {
    const { client, seen } = rlsClient(sharedRows);
    const unfiltered = await forTenant({ orgId: companyA.orgId, client }, (tx) =>
      tx.query<TestRow>("SELECT org_id, order_id, customer_name, total FROM orders"));
    expect(unfiltered.rows.map((row) => row.order_id)).toEqual(["100"]);
    expect(JSON.stringify(unfiltered.rows)).not.toContain("B secret customer");
    expect(seen.some((query) => query.sql.includes("set_config('app.tenant_id'") && query.values[0] === companyA.orgId)).toBe(true);

    const guessed = await forTenant({ orgId: companyA.orgId, client }, (tx) =>
      tx.query<TestRow>("SELECT org_id, order_id FROM orders WHERE order_id = $1", ["200"]));
    expect(guessed.rows).toEqual([]);
    await expect(forTenant({ orgId: companyA.orgId, client }, (tx) =>
      createOrder(tx, companyA.orgId, { customerId: "20", items: [{ productId: "200", quantity: 1 }] })))
      .rejects.toThrow("CUSTOMER_OR_PRODUCT_UNAVAILABLE");
  });

  it("rejects company and user identifiers on every tool schema", () => {
    const validInputs: Record<keyof typeof toolInputSchemas, Record<string, unknown>> = {
      describe_schema: {},
      answer_business_question: { question: businessQuestions[0], year: 2026 },
      compare_designs: { question: businessQuestions[0], year: 2026 },
      list_orders: {},
      get_sales_summary: { fromDate: "2026-01-01", toDate: "2026-02-01", groupBy: "month" },
      create_order: { customerId: "10", items: [{ productId: "30", quantity: 1 }] },
      add_to_draft: { customerId: "10", items: [{ productId: "30", quantity: 1 }] },
      view_draft: {},
      clear_draft: {},
      submit_draft: {},
      open_order_form: {},
      search_order_options: { kind: "customer", query: "Acme" },
      list_company_members: { limit: 50 },
      list_my_companies: {},
      get_company_settings: {},
      update_company_settings: { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 100 },
      update_company_playbook: { monthlySalesTarget: 1000, productTerms: "Net 30", signOffSteps: ["Finance review"] },
      invite_member: { email: "new@example.test" },
      remove_member: { email: "member@example.test" },
      search_sales_policy: { query: "discount for a new customer" },
      find_products: { query: "packing tape", limit: 5 },
      add_policy_document: {
        documentId: "discounts",
        title: "Discounts",
        content: "# Discounts\n\n1. New customers get 10 percent off a first order.\n",
      },
      bulk_import_orders: {
        csv: "order_date,customer_email,product_sku,quantity\n2026-01-10,matrix-a@example.test,MATRIX-A,1\n",
      },
      get_import_status: { importId: "11111111-1111-4111-8111-111111111111" },
      start_sales_report: { year: 2025 },
      generate_sales_report: { year: 2025 },
      get_report_status: { runId: "11111111-1111-4111-8111-111111111111" },
      approve_report: { runId: "11111111-1111-4111-8111-111111111111" },
      list_recent_events: {},
      list_event_subscriptions: {},
      subscribe_to_events: { eventType: "order.created", deliveryMode: "poll" },
      unsubscribe_from_events: { subscriptionId: "11111111-1111-4111-8111-111111111111" },
    };
    expect(Object.keys(toolInputSchemas).sort()).toEqual(Object.keys(validInputs).sort());
    for (const [toolName, schema] of Object.entries(toolInputSchemas)) {
      for (const name of ["org_id", "user_id", "organizationId", "userId"]) {
        expect(schema.safeParse({ ...validInputs[toolName as keyof typeof toolInputSchemas], [name]: companyB.orgId }).success, toolName + " accepted " + name).toBe(false);
      }
    }
  });

  it("does not use company B's guessed KV settings key for company A", async () => {
    const values = new Map([[tenantKey(companyB, "settings"), JSON.stringify({ currency: "XXX", fiscalYearStartMonth: 12, salesThreshold: 999 })]]);
    const kv = {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string) => { values.set(key, value); },
      delete: async (key: string) => { values.delete(key); },
    } as unknown as KVNamespace;
    let neonReads = 0;
    const settings = await getCompanySettings(companyA, kv, async () => {
      neonReads++;
      return { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 0 };
    });
    expect(settings.currency).toBe("USD");
    expect(neonReads).toBe(1);
    expect(tenantKey(companyA, "settings")).not.toBe(tenantKey(companyB, "settings"));
  });

  it("rejects guessed note/resource URIs and company-B prompts through MCP", async () => {
    const attempts: Array<[string, Record<string, unknown>]> = [
      ["resources/read", { uri: "notes://company-b-enterprise/private" }],
      ["resources/read", { uri: "stockroom://company-b-enterprise/orders/200" }],
      ["prompts/list", {}],
      ["prompts/get", { name: "company-b-enterprise-private-report", arguments: {} }],
    ];
    for (const [method, params] of attempts) {
      const result = await callMcp(method, params);
      if (method === "resources/read") {
        expect(result.response.status, result.text).toBe(200);
        expect(result.payload.error?.code).toBe(-32602);
        expect(result.payload.error?.message).toMatch(/^Resource not found:/);
      } else {
        expect(result.response.status, result.text).toBe(404);
        expect(result.payload.error?.message).toBe("Method not found");
      }
      expect(result.text).not.toContain("B secret customer");
    }
  });

  it("lists the search-by-meaning tools as read-only", async () => {
    const result = await callMcp("tools/list");
    const tools = result.payload.result?.tools ?? [];
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool, `${name} is not registered`).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).toBe(false);
    }
  });

  it("links the visible order and sales tools to standard MCP App resources", async () => {
    const resources = await callMcp("resources/list");
    expect(resources.payload.result?.resources?.map((resource) => resource.uri)).toEqual([
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/task-status.html",
    ]);
    const listed = await callMcp("tools/list");
    const expected = [
      ["list_orders", "ui://stockroom/orders-table.html"],
      ["get_sales_summary", "ui://stockroom/sales-chart.html"],
      ["open_order_form", "ui://stockroom/order-form.html"],
    ] as const;

    for (const [name, uri] of expected) {
      const tool = listed.payload.result?.tools?.find((entry) => entry.name === name);
      expect(tool?._meta?.ui?.resourceUri).toBe(uri);
      const read = await callMcp("resources/read", { uri });
      const content = read.payload.result?.contents?.[0];
      expect(content?.uri).toBe(uri);
      expect(content?.mimeType).toBe("text/html;profile=mcp-app");
      expect(content?.text).toContain("<!doctype html>");
    }
  });

  it("keeps order option search available to the widget and scoped to the server tenant", async () => {
    const listed = await callMcp("tools/list");
    const tool = listed.payload.result?.tools?.find((entry) => entry.name === "search_order_options");
    expect(tool?._meta?.ui?.visibility).toEqual(["app"]);
    expect(tool?._meta?.ui?.resourceUri).toBeUndefined();
  });

  it("marks add_policy_document as an admin write that replaces passages", async () => {
    const result = await callMcp("tools/list");
    const tool = result.payload.result?.tools?.find((entry) => entry.name === "add_policy_document");
    expect(tool).toBeDefined();
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });

  it("refuses add_policy_document for a member with a clear 403 message", async () => {
    const member: TenantContext = { ...companyA, role: "member" };
    const result = await callMcp("tools/call", {
      name: "add_policy_document",
      arguments: {
        documentId: "discounts",
        title: "Discounts",
        content: "# Discounts\n\n1. New customers get 10 percent off a first order.\n",
      },
    }, member);

    expect(result.payload.result?.isError).toBe(true);
    expect(result.payload.result?.content?.[0]?.text).toMatch(/Forbidden \(403\)/);
  });

  it("returns the document size limit as a tool error, not a crash", async () => {
    const result = await callMcp("tools/call", {
      name: "add_policy_document",
      arguments: {
        documentId: "discounts",
        title: "Discounts",
        content: "# Discounts\n\n1. " + "a".repeat(20_000),
      },
    });

    expect(result.payload.error?.message ?? result.payload.result?.content?.[0]?.text).toMatch(/20,000 characters/);
  });

  it("denies switching to a non-member company and denies the removed member's next request", async () => {
    const memberships = new Map([[companyA.userId + ":" + companyA.orgId, "admin"]]);
    const db = membershipDb(memberships);
    await expect(resolveTenantContext(db, { sub: companyA.userId, org_id: companyB.orgId })).resolves.toBeNull();
    await expect(resolveTenantContext(db, { sub: companyA.userId, org_id: companyA.orgId })).resolves.toMatchObject({ orgId: companyA.orgId });
    memberships.delete(companyA.userId + ":" + companyA.orgId);
    await expect(resolveTenantContext(db, { sub: companyA.userId, org_id: companyA.orgId })).resolves.toBeNull();
  });

  it("keeps company-B order data on its dedicated route and out of company-A results", async () => {
    const { client: aClient } = rlsClient(sharedRows);
    const { client: bClient } = rlsClient(dedicatedRows);
    const resultA = await forTenant({ orgId: companyA.orgId, client: aClient }, (tx) =>
      listOrders(tx, companyA.orgId, { limit: 20 }));
    const resultB = await forTenant({ orgId: companyB.orgId, client: bClient }, (tx) =>
      tx.query<TestRow>("SELECT org_id, order_id FROM orders"));
    expect(resultA.orders.map((row) => row.order_id)).toEqual(["100"]);
    expect(resultB.rows.map((row) => row.order_id)).toEqual(["200"]);
    expect(JSON.stringify(resultA)).not.toContain("B secret customer");
  });
});
