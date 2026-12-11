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
  list_company_members: { limit: 50 },
  list_my_companies: {},
  get_company_settings: {},
  update_company_settings: { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 1000 },
  invite_member: { email: "member@example.com" },
  remove_member: { email: "member@example.com" },
  search_sales_policy: { query: "Can a new customer get a discount?" },
  find_products: { query: "packing tape", limit: 5 },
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
