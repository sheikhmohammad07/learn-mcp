import { describe, expect, it } from "vitest";
import { businessQuestions } from "../src/sales";
import { toolInputSchemas } from "../src/tool-input-schemas";

const validInputs: Record<keyof typeof toolInputSchemas, Record<string, unknown>> = {
  describe_schema: {},
  answer_business_question: { question: businessQuestions[0], year: 2025 },
  compare_designs: { question: businessQuestions[0], year: 2025 },
  list_orders: {},
  get_sales_summary: { fromDate: "2025-01-01", toDate: "2026-01-01", groupBy: "month" },
  create_order: { customerId: "1", items: [{ productId: "1", quantity: 1 }] },
  add_to_draft: { customerId: "1", items: [{ productId: "1", quantity: 1 }] },
  view_draft: {},
  clear_draft: {},
  submit_draft: {},
  open_order_form: {},
  search_order_options: { kind: "customer", query: "Acme" },
  list_company_members: { limit: 50 },
  list_my_companies: {},
  get_company_settings: {},
  update_company_settings: { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 1000 },
  invite_member: { email: "member@example.com" },
  remove_member: { email: "member@example.com" },
  search_sales_policy: { query: "Can a new customer get a discount?" },
  find_products: { query: "packing tape", limit: 5 },
  add_policy_document: {
    documentId: "discounts",
    title: "Discounts",
    content: "# Discounts\n\n1. New customers get 10 percent off a first order.\n",
  },
  bulk_import_orders: {
    csv: "order_date,customer_email,product_sku,quantity\n2026-01-10,member@example.com,P-101,1\n",
  },
  get_import_status: { importId: "11111111-1111-4111-8111-111111111111" },
  start_sales_report: { year: 2025 },
  get_report_status: { runId: "11111111-1111-4111-8111-111111111111" },
  approve_report: { runId: "11111111-1111-4111-8111-111111111111" },
  list_recent_events: {},
  list_event_subscriptions: {},
  subscribe_to_events: { eventType: "order.created", deliveryMode: "poll" },
  unsubscribe_from_events: { subscriptionId: "11111111-1111-4111-8111-111111111111" },
};

describe("tool tenant identity inputs", () => {
  it.each(Object.entries(toolInputSchemas))(
    "%s refuses caller-supplied company and user identifiers",
    (toolName, schema) => {
      const input = validInputs[toolName as keyof typeof toolInputSchemas];
      for (const key of ["org_id", "user_id", "organizationId", "userId"]) {
        expect(schema.safeParse({ ...input, [key]: "company-b" }).success, `${toolName} accepted ${key}`).toBe(false);
      }
    },
  );
});

describe("add_policy_document input limits", () => {
  const schema = toolInputSchemas.add_policy_document;

  it("explains the 20,000 character limit instead of returning an opaque error", () => {
    const result = schema.safeParse({
      documentId: "discounts",
      title: "Discounts",
      content: "# Discounts\n\n1. " + "a".repeat(20_000),
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/20,000 characters/);
  });

  it("refuses a document ID that is not a lowercase slug", () => {
    expect(schema.safeParse({
      documentId: "Discounts 2026",
      title: "Discounts",
      content: "# Discounts\n\n1. A rule.",
    }).success).toBe(false);
  });

  it("refuses an empty document and an empty title", () => {
    expect(schema.safeParse({ documentId: "discounts", title: "Discounts", content: "" }).success).toBe(false);
    expect(schema.safeParse({ documentId: "discounts", title: "  ", content: "# D\n\n1. A rule." }).success).toBe(false);
  });
});
