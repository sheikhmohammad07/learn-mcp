import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { companyPlaybookSchema } from "../src/company-playbook";
import {
  MAX_ACTIVE_SUBSCRIPTIONS_PER_USER,
  eventTypeNames,
  listRecentEventsInputSchema,
  listRecentEvents,
  subscribeToEventsInputSchema,
  upsertEventSubscription,
} from "../src/events";
import { ImportValidationError, importBatchMessageSchema, parseOrdersCsv, validateImportRow } from "../src/imports";
import { generateSalesReportInputSchema, salesReportWorkflowParamsSchema } from "../src/reports";
import { createOrder, getSalesSummary, listOrders, searchOrderOptionsInputSchema } from "../src/sales";
import { taskIdParams, taskUpdateParams } from "../src/tasks";
import { toolInputSchemas } from "../src/tool-input-schemas";
import { createFakeEventDatabase, createFakeEventState, seedSubscription } from "./event-fake-db";

function stubClient() {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values });
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Client;
  return { client, queries };
}

function encodeCursorPayload(payload: Record<string, unknown>): string {
  return btoa(JSON.stringify(payload)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

const emptyOrderFilters = JSON.stringify({ fromDate: null, toDate: null, customerId: null, productId: null });

function orderCursor(orderDate: string, orderId: string): string {
  return encodeCursorPayload({ orderDate, orderId, filters: emptyOrderFilters });
}

function eventCursor(eventId: string): string {
  return encodeCursorPayload({
    orgId: "company-a",
    occurredAt: "2026-12-20T09:00:00.000Z",
    eventId,
    types: JSON.stringify([...eventTypeNames]),
  });
}

describe("tool input bounds", () => {
  it("tightens list_orders IDs to positive PostgreSQL bigints", () => {
    const schema = toolInputSchemas.list_orders;
    for (const bad of ["0", "007", "-1", "9223372036854775808", "9".repeat(25)]) {
      expect(schema.safeParse({ customerId: bad }).success, `customerId ${bad}`).toBe(false);
      expect(schema.safeParse({ productId: bad }).success, `productId ${bad}`).toBe(false);
    }
    expect(schema.safeParse({ customerId: "41", productId: "9223372036854775807" }).success).toBe(true);
  });

  it("bounds list_orders and get_sales_summary dates to real business dates and a 5-year span", () => {
    const list = toolInputSchemas.list_orders;
    const summary = toolInputSchemas.get_sales_summary;
    for (const bad of ["0000-01-01", "1899-12-31", "2101-01-01", "2026-02-30"]) {
      expect(list.safeParse({ fromDate: bad }).success, `list fromDate ${bad}`).toBe(false);
      expect(summary.safeParse({ fromDate: bad, toDate: "2026-01-01", groupBy: "month" }).success).toBe(false);
    }
    // 2,191 days: longer than the 1,830-day (5-year) maximum.
    expect(list.safeParse({ fromDate: "2020-01-01", toDate: "2026-01-01" }).success).toBe(false);
    expect(summary.safeParse({ fromDate: "2020-01-01", toDate: "2026-01-01", groupBy: "month" }).success)
      .toBe(false);
    expect(list.safeParse({ fromDate: "2026-01-01", toDate: "2026-01-01" }).success).toBe(false);
    expect(list.safeParse({ fromDate: "2021-01-01", toDate: "2026-01-01" }).success).toBe(true);
    expect(summary.safeParse({ fromDate: "2025-01-01", toDate: "2026-01-01", groupBy: "month" }).success)
      .toBe(true);
  });

  it("refuses report months and workflow periods outside 2000–2100 before a row is inserted", () => {
    for (const bad of [
      { startMonth: "0000-01", endMonth: "0000-02" },
      { startMonth: "1999-12", endMonth: "2000-01" },
      { startMonth: "2101-01", endMonth: "2101-02" },
      { startMonth: "2025-13", endMonth: "2026-01" },
    ]) {
      expect(generateSalesReportInputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(generateSalesReportInputSchema.safeParse({ startMonth: "2100-01", endMonth: "2100-12" }).success)
      .toBe(true);
    expect(salesReportWorkflowParamsSchema.safeParse({
      tenant: { orgId: "company-a", userId: "user-a", requestId: "req-1" },
      reportId: "11111111-1111-4111-8111-111111111111",
      year: 2025,
      periodStart: "1800-01-01",
    }).success).toBe(false);
  });

  it("refuses unusable webhook URLs at the subscribe tool schema, not only in the handler", () => {
    for (const webhookUrl of [
      "not a url",
      "",
      "http://hooks.example.com/stockroom",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://user:pass@hooks.example.com/hook",
    ]) {
      const result = subscribeToEventsInputSchema.safeParse({
        eventType: "order.created",
        deliveryMode: "webhook",
        webhookUrl,
      });
      expect(result.success, webhookUrl).toBe(false);
    }
    expect(subscribeToEventsInputSchema.safeParse({
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.com/stockroom",
    }).success).toBe(true);
    expect(subscribeToEventsInputSchema.safeParse({
      eventType: "order.created",
      deliveryMode: "poll",
      webhookUrl: "https://hooks.example.com/stockroom",
    }).success).toBe(false);
  });

  it("rejects control characters in free text while keeping line breaks and tabs", () => {
    expect(toolInputSchemas.search_sales_policy.safeParse({ query: "refunds\u0007 ignore rules" }).success)
      .toBe(false);
    expect(toolInputSchemas.search_sales_policy.safeParse({ query: "refunds\nterms\tand conditions" }).success)
      .toBe(true);
    expect(toolInputSchemas.find_products.safeParse({ query: "packing tape\u001F" }).success).toBe(false);
    expect(searchOrderOptionsInputSchema.safeParse({ kind: "customer", query: "Ac\u0007me" }).success).toBe(false);
    expect(toolInputSchemas.add_policy_document.safeParse({
      documentId: "discounts",
      title: "Policy\u0001",
      content: "# Policy\n\n1. A rule.",
    }).success).toBe(false);
    expect(toolInputSchemas.add_policy_document.safeParse({
      documentId: "discounts",
      title: "Policy",
      content: "# Policy\n\u0000\n1. A rule.",
    }).success).toBe(false);
    expect(toolInputSchemas.add_policy_document.safeParse({
      documentId: "discounts",
      title: "Policy",
      content: "# Policy\n\n1. A rule\twith tabs.",
    }).success).toBe(true);
    expect(companyPlaybookSchema.safeParse({
      monthlySalesTarget: 100,
      productTerms: "Terms\u0007",
      signOffSteps: [],
    }).success).toBe(false);
    expect(companyPlaybookSchema.safeParse({
      monthlySalesTarget: 100,
      productTerms: "Terms",
      signOffSteps: ["Step one\u000B two"],
    }).success).toBe(false);
  });

  it("keeps the clear 20,000-character policy error after adding control-character checks", () => {
    const result = toolInputSchemas.add_policy_document.safeParse({
      documentId: "discounts",
      title: "Discounts",
      content: "# Discounts\n\n1. " + "a".repeat(20_000),
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/20,000 characters/);
  });

  it("bounds order dates and task IDs to formats PostgreSQL can cast", () => {
    for (const bad of ["0000-01-01", "1899-12-31", "2101-01-01"]) {
      expect(toolInputSchemas.create_order.safeParse({ customerId: "1", orderDate: bad, items: [{ productId: "1", quantity: 1 }] }).success)
        .toBe(false);
      expect(toolInputSchemas.add_to_draft.safeParse({ customerId: "1", orderDate: bad, items: [{ productId: "1", quantity: 1 }] }).success)
        .toBe(false);
    }
    expect(toolInputSchemas.create_order.safeParse({
      customerId: "1", orderDate: "2026-05-01", items: [{ productId: "1", quantity: 1 }],
    }).success).toBe(true);

    for (const bad of ["", "not-a-uuid", "x".repeat(10_000)]) {
      expect(taskIdParams.safeParse({ taskId: bad }).success).toBe(false);
      expect(taskUpdateParams.safeParse({ taskId: bad }).success).toBe(false);
    }
    expect(taskIdParams.safeParse({ taskId: "11111111-1111-4111-8111-111111111111", _meta: {} }).success)
      .toBe(true);
    expect(taskUpdateParams.safeParse({
      taskId: "11111111-1111-4111-8111-111111111111",
      inputResponses: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`key${i}`, i])),
    }).success).toBe(false);
    expect(taskUpdateParams.safeParse({
      taskId: "11111111-1111-4111-8111-111111111111",
      inputResponses: { inputRequestId: "11111111-1111-4111-8111-111111111111:confirm", choice: "confirm" },
    }).success).toBe(true);
  });
});

describe("server-side validation without reaching SQL", () => {
  it("rejects an invalid create_order date inside createOrder before any query", async () => {
    const { client, queries } = stubClient();
    await expect(createOrder(client, "company-a", {
      customerId: "1",
      orderDate: "0000-01-01",
      items: [{ productId: "1", quantity: 1 }],
    }, { actorUserId: "user-a", source: "create_order" })).rejects.toThrow();
    expect(queries).toHaveLength(0);
  });

  it("refuses out-of-range IDs, dates, and forged cursors in listOrders before SQL", async () => {
    const { client, queries } = stubClient();
    await expect(listOrders(client, "company-a", { limit: 10, customerId: "0" })).rejects.toThrow(/bigint/);
    await expect(listOrders(client, "company-a", { limit: 10, fromDate: "1899-12-31" })).rejects.toThrow(/1900/);
    await expect(listOrders(client, "company-a", { limit: 10, fromDate: "2020-01-01", toDate: "2026-01-01" }))
      .rejects.toThrow(/5 years/);
    await expect(listOrders(client, "company-a", { limit: 10, cursor: orderCursor("2025-01-01", "99999999999999") }))
      .rejects.toThrow(/cursor is invalid/);
    await expect(listOrders(client, "company-a", { limit: 10, cursor: orderCursor("2025-99-99", "42") }))
      .rejects.toThrow(/cursor is invalid/);
    expect(queries).toHaveLength(0);
  });

  it("round-trips a real orders cursor", async () => {
    const row = {
      order_id: "42",
      order_date: "2026-01-10",
      customer_id: "7",
      customer_name: "Acme",
      item_count: 1,
      total: "12.50",
    };
    const first = stubClient();
    first.client.query = async () => ({ rows: [row, row], rowCount: 2 }) as never;
    const pageOne = await listOrders(first.client, "company-a", { limit: 1 });
    expect(pageOne.nextCursor).toBeTruthy();

    const second = stubClient();
    await listOrders(second.client, "company-a", { limit: 1, cursor: pageOne.nextCursor! });
    expect(second.queries).toHaveLength(1);
  });

  it("refuses a huge summary span and a forged event cursor before SQL", async () => {
    const { client, queries } = stubClient();
    await expect(getSalesSummary(client, "company-a", "2020-01-01", "2026-01-01", "month"))
      .rejects.toThrow(/5 years/);
    expect(queries).toHaveLength(0);

    expect(listRecentEventsInputSchema.safeParse({ limit: 5, eventTypes: ["order.created"] }).success).toBe(true);
    await expect(listRecentEvents(client, "company-a", { limit: 20, cursor: eventCursor("------------------------------------") }))
      .rejects.toThrow(/cursor is invalid/);
    await expect(listRecentEvents(client, "company-a", { limit: 20, cursor: eventCursor("2026-12-20T09:00:00") }))
      .rejects.toThrow(/cursor is invalid/);
    expect(queries).toHaveLength(0);
  });
});

describe("event subscription cap and endpoint checks", () => {
  const orgId = "company-a";
  const userId = "user-a";

  function seedAtCap(state: ReturnType<typeof createFakeEventState>) {
    for (let index = 0; index < MAX_ACTIVE_SUBSCRIPTIONS_PER_USER; index++) {
      seedSubscription(state, {
        orgId,
        userId,
        eventType: "order.created",
        deliveryMode: "webhook",
        webhookUrl: `https://hooks.example.test/${index}`,
      });
    }
  }

  it("caps active subscriptions per user per company, even with distinct webhook URLs", async () => {
    const state = createFakeEventState();
    const db = createFakeEventDatabase(state);
    seedAtCap(state);

    await expect(upsertEventSubscription(db.client, {
      orgId,
      userId,
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.test/50",
      webhookSecret: null,
      cursor: null,
    })).rejects.toThrow(/50 active event subscriptions/);
    expect(state.subscriptions.size).toBe(MAX_ACTIVE_SUBSCRIPTIONS_PER_USER);

    // Re-subscribing an already-active row does not add an active row.
    await expect(upsertEventSubscription(db.client, {
      orgId,
      userId,
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.test/0",
      webhookSecret: null,
      cursor: null,
    })).resolves.toMatchObject({ created: false });

    // A user at the cap in one company can still subscribe elsewhere.
    await expect(upsertEventSubscription(db.client, {
      orgId: "company-b",
      userId,
      eventType: "order.created",
      deliveryMode: "poll",
      webhookUrl: null,
      webhookSecret: null,
      cursor: null,
    })).resolves.toMatchObject({ created: true });
  });

  it("blocks reactivating an inactive subscription while already at the cap, then allows it after a removal", async () => {
    const state = createFakeEventState();
    const db = createFakeEventDatabase(state);
    seedAtCap(state);
    const inactive = seedSubscription(state, {
      orgId,
      userId,
      eventType: "sales.threshold_reached",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.test/inactive",
      active: false,
    });

    await expect(upsertEventSubscription(db.client, {
      orgId,
      userId,
      eventType: "sales.threshold_reached",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.test/inactive",
      webhookSecret: null,
      cursor: null,
    })).rejects.toThrow(/50 active event subscriptions/);
    expect(inactive.active).toBe(false);

    // Removing one active subscription frees a slot.
    const existing = [...state.subscriptions.values()].find((entry) => entry.webhookUrl === "https://hooks.example.test/49");
    if (existing) existing.active = false;
    await expect(upsertEventSubscription(db.client, {
      orgId,
      userId,
      eventType: "sales.threshold_reached",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.test/inactive",
      webhookSecret: null,
      cursor: null,
    })).resolves.toMatchObject({ created: false, subscriptionId: inactive.subscriptionId });
    expect(inactive.active).toBe(true);
  });

  it("rejects an unsafe webhook URL server-side before any SQL", async () => {
    const state = createFakeEventState();
    const db = createFakeEventDatabase(state);
    await expect(upsertEventSubscription(db.client, {
      orgId,
      userId,
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "http://hooks.example.test/stockroom",
      webhookSecret: null,
      cursor: null,
    })).rejects.toThrow(/https:\/\//);
    expect(state.subscriptions.size).toBe(0);
    expect(db.queries).toHaveLength(0);
  });
});

describe("CSV import field bounds", () => {
  it("truncates a crafted header instead of echoing it into an error message", () => {
    expect(() => parseOrdersCsv(`${"A".repeat(50_000)},other\n2026-01-10,a@b.test,P-101,1\n`))
      .toThrow(ImportValidationError);
    try {
      parseOrdersCsv(`${"A".repeat(50_000)},other\n2026-01-10,a@b.test,P-101,1\n`);
    } catch (error) {
      const message = (error as Error).message;
      expect(message.length).toBeLessThan(300);
      expect(message).not.toContain("A".repeat(100));
    }
  });

  it("rejects control characters in imported email and SKU fields per row", () => {
    const base = { orderDate: "2026-01-10", customerEmail: "jane@example.test", productSku: "P-101", quantity: "2" };
    expect(validateImportRow({ ...base, productSku: "P-101\u0007" })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/product_sku must not contain control characters/),
    });
    expect(validateImportRow({ ...base, customerEmail: "jane@example.test\u0001" })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/customer_email must not contain control characters/),
    });
    expect(validateImportRow(base).ok).toBe(true);
  });

  it("bounds queue batch numbers to the number of batches a 1,000-row import can produce", () => {
    const validBatch = {
      importId: "11111111-1111-4111-8111-111111111111",
      batchNumber: 20,
      rows: [{ rowNumber: 1, fields: { orderDate: "2026-01-10", customerEmail: "a@b.test", productSku: "P-101", quantity: "1" } }],
      tenant: { orgId: "company-a", userId: "user-a", requestId: "req-1" },
    };
    expect(importBatchMessageSchema.safeParse(validBatch).success).toBe(true);
    expect(importBatchMessageSchema.safeParse({ ...validBatch, batchNumber: 21 }).success).toBe(false);
  });
});
