import type { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  DEAD_LETTER_PUBLISH_REASON,
  EVENTS_DLQ_NAME,
  EVENTS_QUEUE_NAME,
  eventPublishMessageSchema,
  handleEventQueueBatch,
  processEventMessage,
  type EventQueueDeps,
} from "../src/event-queue";
import {
  deliverWebhookEvent,
  enqueueBusinessEvents,
  generateWebhookSecret,
  listEventSubscriptionRows,
  listRecentEvents,
  listRecentEventsInputSchema,
  removeEventSubscription,
  signWebhookDelivery,
  upsertEventSubscription,
  validateWebhookUrl,
  type EventQueueSender,
  type StoredEventRow,
} from "../src/events";
import { createOrder } from "../src/sales";
import {
  createFakeEventDatabase,
  createFakeEventState,
  seedCompanySettings,
  seedEvent,
  seedOrderTotal,
  seedSubscription,
  type FakeEventState,
} from "./event-fake-db";

const orgA = "company-a";
const orgB = "company-b";
const userA = "user-a";

const orderEventId = "11111111-1111-4111-8111-111111111111";
const secondEventId = "22222222-2222-4222-8222-222222222222";
const thirdEventId = "33333333-3333-4333-8333-333333333333";
const otherCompanyEventId = "44444444-4444-4444-8444-444444444444";
const subscriptionId = "55555555-5555-4555-8555-555555555555";

/**
 * `createOrder` runs four queries the event fake does not know, so they live
 * here and everything else falls through to it. One client answers both the
 * order rows and the outbox rows, which is the property the first two tests
 * are about.
 */
function createSalesDatabase() {
  const state = createFakeEventState();
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const events = createFakeEventDatabase(state, queries);
  const customers = new Map<string, string>();
  const products = new Map<string, string>();
  let nextOrderId = 5000;
  // Set once to make the month-total read fail after the outbox row exists.
  let failMonthTotal = false;

  async function query(sql: string, values: unknown[] = []) {
    queries.push({ sql, values });

    if (sql.includes("SELECT customer_name FROM customers")) {
      const [orgId, customerId] = values as [string, string];
      const name = customers.get(`${orgId}:${customerId}`);
      return name === undefined
        ? { rows: [], rowCount: 0 }
        : { rows: [{ customer_name: name }], rowCount: 1 };
    }

    if (sql.includes("FROM products") && sql.includes("product_id = ANY")) {
      const [orgId, productIds] = values as [string, string[]];
      const rows = productIds.flatMap((productId) => {
        const listPrice = products.get(`${orgId}:${productId}`);
        return listPrice === undefined ? [] : [{ product_id: productId, list_price: listPrice }];
      });
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("INSERT INTO orders")) {
      const [orgId, , orderDate] = values as [string, string, string];
      const orderId = String(nextOrderId++);
      // The threshold check reads month totals from these rows, so the fake
      // records the order the same way the real tables would.
      seedOrderTotal(state, `${orgId}:${orderId}`, { orgId, orderDate, quantity: 0, unitPrice: "0.00" });
      return { rows: [{ order_id: orderId }], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO order_items")) {
      const [orgId, orderId, , , quantity, unitPrice] = values as [string, string, number, string, number, string];
      const order = state.orders.get(`${orgId}:${orderId}`);
      if (!order) throw new Error("Fake database: order item for a missing order.");
      order.quantity = quantity;
      order.unitPrice = unitPrice;
      return { rows: [], rowCount: 1 };
    }

    if (failMonthTotal && sql.includes("coalesce(sum(i.quantity * i.unit_price)")) {
      throw new Error("The month total could not be read.");
    }

    return events.query(sql, values);
  }

  return {
    client: { query } as unknown as Client,
    state,
    queries,
    seedCustomer(orgId: string, customerId: string, name: string) {
      customers.set(`${orgId}:${customerId}`, name);
    },
    seedProduct(orgId: string, productId: string, listPrice: string) {
      products.set(`${orgId}:${productId}`, listPrice);
    },
    failMonthTotalOnNextRead() {
      failMonthTotal = true;
    },
  };
}

/**
 * Runs `work` the way the caller's transaction does: when it throws, every row
 * it wrote is put back, which is what ROLLBACK does in Postgres.
 */
async function inTransaction<T>(db: { state: FakeEventState }, work: () => Promise<T>): Promise<T> {
  const before = structuredClone(db.state);
  try {
    return await work();
  } catch (error) {
    Object.assign(db.state, before);
    throw error;
  }
}

function newOrder(orderDate: string, quantity = 2) {
  return {
    customerId: "10",
    orderDate,
    items: [{ productId: "30", quantity }],
  };
}

function seededSalesDatabase(threshold: string | null = null) {
  const db = createSalesDatabase();
  db.seedCustomer(orgA, "10", "Jane Doe");
  db.seedProduct(orgA, "30", "12.50");
  seedCompanySettings(db.state, orgA, { currency: "USD", salesThreshold: threshold });
  return db;
}

describe("transactional outbox", () => {
  it("writes the outbox row through the same client as the order", async () => {
    const db = seededSalesDatabase();

    const created = await createOrder(
      db.client,
      orgA,
      newOrder("2026-01-10"),
      { actorUserId: userA, source: "create_order" },
    );

    expect(created).toMatchObject({
      orderDate: "2026-01-10",
      lineCount: 1,
      total: "25.00",
      customerName: "Jane Doe",
    });
    expect(created.eventIds).toHaveLength(1);

    const [event] = [...db.state.events.values()];
    expect(event).toMatchObject({
      orgId: orgA,
      eventType: "order.created",
      actorUserId: userA,
      source: "create_order",
      publishedAt: null,
      publishAttempts: 0,
    });
    expect(event?.eventId).toBe(created.eventIds[0]);
    expect(event?.payload).toMatchObject({
      orderId: created.orderId,
      orderDate: "2026-01-10",
      lineCount: 1,
      total: "25.00",
      currency: "USD",
      customer: { id: "10", name: "Jane Doe" },
    });
    expect(event?.dedupeKey).toBe(`order.created:${created.orderId}`);

    // Both inserts went through the one client, and nothing was published:
    // publishing only happens after the transaction commits.
    expect(db.queries.some((entry) => entry.sql.includes("INSERT INTO orders"))).toBe(true);
    expect(db.queries.some((entry) => entry.sql.includes("INSERT INTO public.business_events"))).toBe(true);
    expect(db.state.events.size).toBe(1);
  });

  it("leaves no order and no event when the transaction rolls back", async () => {
    // A threshold makes the emission read the month total after the outbox row
    // has been written, which is where this transaction fails.
    const db = seededSalesDatabase("20.00");
    db.failMonthTotalOnNextRead();

    await expect(
      inTransaction(db, () =>
        createOrder(db.client, orgA, newOrder("2026-01-10"), { actorUserId: userA, source: "create_order" })),
    ).rejects.toThrow("The month total could not be read.");

    // The insert statement really ran, so the outbox row existed inside the
    // transaction; the rollback removed it along with the order.
    expect(db.queries.some((entry) => entry.sql.includes("INSERT INTO public.business_events"))).toBe(true);
    expect(db.state.events.size).toBe(0);
    expect(db.state.orders.size).toBe(0);
    expect(db.state.thresholdMarks.size).toBe(0);
  });

  it("emits sales.threshold_reached once per company, month and threshold", async () => {
    const db = seededSalesDatabase("20.00");
    const emission = { actorUserId: userA, source: "create_order" as const };
    const thresholdEvents = () =>
      [...db.state.events.values()].filter((event) => event.eventType === "sales.threshold_reached");

    // 2 x 12.50 crosses the 20.00 threshold for January.
    const first = await createOrder(db.client, orgA, newOrder("2026-01-10"), emission);
    expect(first.eventIds).toHaveLength(2);
    expect(thresholdEvents()).toHaveLength(1);
    expect(thresholdEvents()[0]?.payload).toMatchObject({
      month: "2026-01",
      totalSales: "25.00",
      threshold: "20.00",
      triggerOrderId: first.orderId,
    });

    // A later order in the same month crosses again on the numbers but not on
    // the mark, so it only adds `order.created`.
    const second = await createOrder(db.client, orgA, newOrder("2026-01-12", 1), emission);
    expect(second.eventIds).toHaveLength(1);
    expect(thresholdEvents()).toHaveLength(1);

    // Another month is another mark.
    await createOrder(db.client, orgA, newOrder("2026-02-05"), emission);
    expect(thresholdEvents()).toHaveLength(2);

    // And so is another threshold value for a month already crossed.
    seedCompanySettings(db.state, orgA, { currency: "USD", salesThreshold: "10.00" });
    await createOrder(db.client, orgA, newOrder("2026-02-08", 1), emission);
    expect(thresholdEvents()).toHaveLength(3);

    const orderCount = [...db.state.events.values()].filter((event) => event.eventType === "order.created");
    expect(orderCount).toHaveLength(4);
    expect(db.state.events.size).toBe(7);
  });

  it("keeps a second company's threshold separate", async () => {
    const db = seededSalesDatabase("20.00");
    db.seedCustomer(orgB, "10", "Other Tenant");
    db.seedProduct(orgB, "30", "12.50");
    seedCompanySettings(db.state, orgB, { currency: "EUR", salesThreshold: "20.00" });

    const emission = { actorUserId: userA, source: "create_order" as const };
    await createOrder(db.client, orgA, newOrder("2026-01-10"), emission);
    // company-b has no orders at all, so nothing crosses for it.
    await createOrder(
      db.client,
      orgB,
      { customerId: "10", orderDate: "2026-01-11", items: [{ productId: "30", quantity: 1 }] },
      emission,
    );

    const marks = [...db.state.thresholdMarks];
    expect(marks.filter((mark) => mark.startsWith(`${orgA}|`))).toHaveLength(1);
    expect(marks.filter((mark) => mark.startsWith(`${orgB}|`))).toHaveLength(0);
  });
});

describe("list_recent_events", () => {
  function seedEvents() {
    const state = createFakeEventState();
    seedEvent(state, {
      eventId: orderEventId,
      orgId: orgA,
      eventType: "order.created",
      dedupeKey: "order.created:9001",
      occurredAt: "2026-12-20T09:00:00.000Z",
      payload: { orderId: "9001" },
    });
    seedEvent(state, {
      eventId: secondEventId,
      orgId: orgA,
      eventType: "sales.threshold_reached",
      dedupeKey: "sales.threshold_reached:2026-12:100.00",
      occurredAt: "2026-12-20T10:00:00.000Z",
      payload: { month: "2026-12", totalSales: "120.00", threshold: "100.00", currency: "USD", triggerOrderId: "9002" },
    });
    seedEvent(state, {
      eventId: thirdEventId,
      orgId: orgA,
      eventType: "order.created",
      dedupeKey: "order.created:9003",
      occurredAt: "2026-12-20T11:00:00.000Z",
      payload: { orderId: "9003" },
    });
    seedEvent(state, {
      eventId: otherCompanyEventId,
      orgId: orgB,
      eventType: "order.created",
      dedupeKey: "order.created:9004",
      occurredAt: "2026-12-20T12:00:00.000Z",
      payload: { orderId: "9004" },
    });
    return createFakeEventDatabase(state);
  }

  it("returns this company's events newest first and nothing from another", async () => {
    const db = seedEvents();

    const mine = await listRecentEvents(db.client, orgA, listRecentEventsInputSchema.parse({}));
    expect(mine.events.map((event) => event.eventId)).toEqual([thirdEventId, secondEventId, orderEventId]);
    expect(mine.nextCursor).toBeNull();
    expect(mine.events[1]).toMatchObject({ eventType: "sales.threshold_reached", occurredAt: "2026-12-20T10:00:00.000Z" });

    const theirs = await listRecentEvents(db.client, orgB, listRecentEventsInputSchema.parse({}));
    expect(theirs.events.map((event) => event.eventId)).toEqual([otherCompanyEventId]);
  });

  it("filters by event type when the client asks for one", async () => {
    const db = seedEvents();

    const onlyOrders = await listRecentEvents(
      db.client,
      orgA,
      listRecentEventsInputSchema.parse({ eventTypes: ["order.created"] }),
    );
    expect(onlyOrders.events.map((event) => event.eventId)).toEqual([thirdEventId, orderEventId]);
  });

  it("pages with an opaque cursor and refuses a cursor from anywhere else", async () => {
    const db = seedEvents();
    const firstPage = listRecentEventsInputSchema.parse({ limit: 2 });

    const pageOne = await listRecentEvents(db.client, orgA, firstPage);
    expect(pageOne.events.map((event) => event.eventId)).toEqual([thirdEventId, secondEventId]);
    expect(pageOne.nextCursor).toBeTruthy();

    const pageTwo = await listRecentEvents(db.client, orgA, { ...firstPage, cursor: pageOne.nextCursor ?? "" });
    expect(pageTwo.events.map((event) => event.eventId)).toEqual([orderEventId]);
    expect(pageTwo.nextCursor).toBeNull();

    // The cursor carries the company it was issued for.
    await expect(
      listRecentEvents(db.client, orgB, { ...firstPage, cursor: pageOne.nextCursor ?? "" }),
    ).rejects.toThrow(/invalid or does not match/);

    // ...and the filter it belongs to, so a page cannot be reinterpreted.
    await expect(
      listRecentEvents(db.client, orgA, {
        ...listRecentEventsInputSchema.parse({ limit: 2, eventTypes: ["order.created"] }),
        cursor: pageOne.nextCursor ?? "",
      }),
    ).rejects.toThrow(/invalid or does not match/);
  });

  it("validates its own input", () => {
    expect(listRecentEventsInputSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(listRecentEventsInputSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(listRecentEventsInputSchema.safeParse({ eventTypes: ["orders.created"] }).success).toBe(false);
    expect(listRecentEventsInputSchema.safeParse({ orgId: orgB }).success).toBe(false);
    expect(listRecentEventsInputSchema.safeParse({}).success).toBe(true);
  });
});

describe("subscriptions", () => {
  it("adds, lists and removes a subscription for one user in one company", async () => {
    const db = createFakeEventDatabase();

    const created = await upsertEventSubscription(db.client, {
      orgId: orgA,
      userId: userA,
      eventType: "order.created",
      deliveryMode: "poll",
      webhookUrl: null,
      webhookSecret: null,
      cursor: null,
    });
    expect(created.created).toBe(true);
    expect(created.subscriptionId).toMatch(/^[0-9a-f-]{36}$/i);

    // Re-subscribing reactivates the same row instead of adding a second one.
    const again = await upsertEventSubscription(db.client, {
      orgId: orgA,
      userId: userA,
      eventType: "order.created",
      deliveryMode: "poll",
      webhookUrl: null,
      webhookSecret: null,
      cursor: null,
    });
    expect(again).toMatchObject({ subscriptionId: created.subscriptionId, created: false });
    expect(db.state.subscriptions.size).toBe(1);

    const rows = await listEventSubscriptionRows(db.client, orgA, userA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventType: "order.created", deliveryMode: "poll", active: true });

    // Another company and another user see none of it.
    expect(await listEventSubscriptionRows(db.client, orgB, userA)).toEqual([]);
    expect(await listEventSubscriptionRows(db.client, orgA, "user-b")).toEqual([]);

    // Another company cannot switch this subscription off.
    expect(await removeEventSubscription(db.client, orgB, userA, created.subscriptionId)).toBe(false);
    expect(db.state.subscriptions.get(created.subscriptionId)?.active).toBe(true);

    expect(await removeEventSubscription(db.client, orgA, userA, created.subscriptionId)).toBe(true);
    expect(db.state.subscriptions.get(created.subscriptionId)?.active).toBe(false);
    expect(await removeEventSubscription(db.client, orgA, userA, created.subscriptionId)).toBe(false);
  });

  it("records a delivery once, so a redelivered message does not send twice", async () => {
    const state = createFakeEventState();
    seedEvent(state, {
      eventId: orderEventId,
      orgId: orgA,
      eventType: "order.created",
      dedupeKey: "order.created:9001",
      occurredAt: "2026-12-20T09:00:00.000Z",
      payload: { orderId: "9001" },
    });
    seedSubscription(state, {
      orgId: orgA,
      userId: userA,
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.test/stockroom",
      webhookSecret: generateWebhookSecret(),
      subscriptionId,
    });

    const { delivered, deps, bindings } = queueHarness(state);
    const message = publishMessage(orgA, [orderEventId]);

    expect(await processEventMessage(message, bindings, deps)).toEqual({ outcome: "processed" });
    expect(await processEventMessage(message, bindings, deps)).toEqual({ outcome: "processed" });

    expect(delivered).toHaveLength(1);
    expect(state.deliveries.size).toBe(1);
    const [event] = [...state.events.values()];
    expect(event?.publishedAt).not.toBeNull();
    expect(event?.publishAttempts).toBe(2);
  });

  it("refuses delivery to a user removed since the event was written", async () => {
    const state = createFakeEventState();
    seedEvent(state, {
      eventId: orderEventId,
      orgId: orgA,
      eventType: "order.created",
      dedupeKey: "order.created:9001",
      occurredAt: "2026-12-20T09:00:00.000Z",
      payload: { orderId: "9001" },
    });
    seedSubscription(state, {
      orgId: orgA,
      userId: userA,
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.test/stockroom",
      webhookSecret: generateWebhookSecret(),
      subscriptionId,
    });

    // The member was removed between the event and the publish pass.
    const { delivered, deps, bindings } = queueHarness(state, { role: null });
    expect(await processEventMessage(publishMessage(orgA, [orderEventId]), bindings, deps)).toEqual({ outcome: "processed" });

    expect(delivered).toHaveLength(0);
    expect(state.deliveries.size).toBe(0);
    expect(state.subscriptions.get(subscriptionId)?.active).toBe(false);
  });

  it("deactivates a webhook whose endpoint is no longer allowed", async () => {
    const state = createFakeEventState();
    seedEvent(state, {
      eventId: orderEventId,
      orgId: orgA,
      eventType: "order.created",
      dedupeKey: "order.created:9001",
      occurredAt: "2026-12-20T09:00:00.000Z",
      payload: { orderId: "9001" },
    });
    seedSubscription(state, {
      orgId: orgA,
      userId: userA,
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "http://hooks.example.test/stockroom",
      webhookSecret: generateWebhookSecret(),
      subscriptionId,
    });

    const { delivered, deps, bindings } = queueHarness(state);
    expect(await processEventMessage(publishMessage(orgA, [orderEventId]), bindings, deps)).toEqual({ outcome: "processed" });

    expect(delivered).toHaveLength(0);
    expect(state.subscriptions.get(subscriptionId)?.active).toBe(false);
    expect(state.deliveries.get(`${orgA}|${subscriptionId}|${orderEventId}`)).toMatchObject({
      status: "failed",
      lastError: expect.stringMatching(/https:\/\//),
    });
  });

  it("cannot publish another company's events", async () => {
    const state = createFakeEventState();
    seedEvent(state, {
      eventId: orderEventId,
      orgId: orgA,
      eventType: "order.created",
      dedupeKey: "order.created:9001",
      occurredAt: "2026-12-20T09:00:00.000Z",
      payload: { orderId: "9001" },
    });
    seedSubscription(state, {
      orgId: orgA,
      userId: userA,
      eventType: "order.created",
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.example.test/stockroom",
      webhookSecret: generateWebhookSecret(),
      subscriptionId,
    });

    const { delivered, deps, bindings } = queueHarness(state);
    const result = await processEventMessage(publishMessage(orgB, [orderEventId]), bindings, deps);

    expect(result).toEqual({ outcome: "skipped" });
    expect(delivered).toHaveLength(0);
    expect(state.deliveries.size).toBe(0);
    expect([...state.events.values()][0]?.publishedAt).toBeNull();
    expect(state.subscriptions.get(subscriptionId)?.active).toBe(true);
  });

  it("records a dead-lettered publish without dropping the outbox row", async () => {
    const state = createFakeEventState();
    seedEvent(state, {
      eventId: orderEventId,
      orgId: orgA,
      eventType: "order.created",
      dedupeKey: "order.created:9001",
      occurredAt: "2026-12-20T09:00:00.000Z",
      payload: { orderId: "9001" },
    });

    const { deps, bindings } = queueHarness(state);
    const acked: string[] = [];
    const retried: string[] = [];
    await handleEventQueueBatch(
      {
        queue: EVENTS_DLQ_NAME,
        messages: [{
          body: publishMessage(orgA, [orderEventId]),
          ack: () => acked.push("ack"),
          retry: () => retried.push("retry"),
        }],
      },
      bindings,
      deps,
    );

    expect(acked).toEqual(["ack"]);
    expect(retried).toEqual([]);
    const [event] = [...state.events.values()];
    expect(event).toMatchObject({
      publishedAt: null,
      lastError: DEAD_LETTER_PUBLISH_REASON,
      publishAttempts: 1,
    });
    expect(DEAD_LETTER_PUBLISH_REASON).toMatch(/list_recent_events/);
  });

  it("acknowledges each message of a publish batch on its own", async () => {
    const state = createFakeEventState();
    const { deps, bindings } = queueHarness(state);
    const acked: number[] = [];
    const retried: number[] = [];

    await handleEventQueueBatch(
      {
        queue: EVENTS_QUEUE_NAME,
        messages: [
          { body: { not: "a valid message" }, ack: () => acked.push(1), retry: () => retried.push(1) },
          { body: publishMessage(orgA, ["99999999-9999-4999-8999-999999999999"]), ack: () => acked.push(2), retry: () => retried.push(2) },
        ],
      },
      bindings,
      deps,
    );

    // A message that fails schema validation is skipped, not retried forever.
    expect(acked).toEqual([1, 2]);
    expect(retried).toEqual([]);
  });
});

describe("webhook endpoints", () => {
  it("accepts a public https endpoint and refuses the rest", () => {
    expect(validateWebhookUrl("https://hooks.example.test/stockroom")).toBeNull();

    const refused: Array<[string, RegExp]> = [
      ["http://hooks.example.test/stockroom", /https:\/\//],
      ["https://user:pass@hooks.example.test/stockroom", /credentials/],
      ["https://localhost/stockroom", /local or internal/],
      ["https://127.0.0.1/stockroom", /loopback/],
      ["https://10.1.2.3/stockroom", /private range/],
      ["https://169.254.169.254/latest/meta-data", /link-local/],
      ["https://192.168.1.4/stockroom", /private range/],
      ["https://[::1]/stockroom", /loopback/],
      ["https://metadata.google.internal/stockroom", /local or internal/],
      ["not a url", /not a valid URL/],
    ];
    for (const [url, reason] of refused) {
      expect(validateWebhookUrl(url)).toMatch(reason);
    }
  });

  it("signs a delivery over the event id, timestamp and body", async () => {
    const secret = generateWebhookSecret();
    const body = JSON.stringify({ eventId: orderEventId, name: "order.created" });
    const headers = await signWebhookDelivery({ secret, eventId: orderEventId, timestamp: 1_766_000_000, body });

    expect(headers).toMatchObject({
      "content-type": "application/json",
      "webhook-id": orderEventId,
      "webhook-timestamp": "1766000000",
    });
    expect(headers["webhook-signature"]).toBe(
      `v1=${await hmacBase64(secret, `${orderEventId}.1766000000.${body}`)}`,
    );

    // Changing any part of the signed message changes the signature.
    const other = await signWebhookDelivery({ secret, eventId: orderEventId, timestamp: 1_766_000_001, body });
    expect(other["webhook-signature"]).not.toBe(headers["webhook-signature"]);
    const otherBody = await signWebhookDelivery({ secret, eventId: orderEventId, timestamp: 1_766_000_000, body: `${body} ` });
    expect(otherBody["webhook-signature"]).not.toBe(headers["webhook-signature"]);
  });

  it("POSTs the signed body and never follows a redirect", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const post = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await deliverWebhookEvent(
      {
        url: "https://hooks.example.test/stockroom",
        secret: generateWebhookSecret(),
        orgId: orgA,
        event: storedEvent(),
      },
      { post },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://hooks.example.test/stockroom");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.redirect).toBe("manual");

    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["webhook-id"]).toBe(orderEventId);
    expect(headers["webhook-signature"]).toMatch(/^v1=/);

    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      eventId: orderEventId,
      name: "order.created",
      timestamp: "2026-12-20T09:00:00.000Z",
      tenant: { orgId: orgA },
      cursor: orderEventId,
      data: { orderId: "9001" },
    });
  });

  it("throws on a non-2xx answer so the queue retries the message", async () => {
    const post = (async () => new Response("busy", { status: 503 })) as typeof fetch;

    await expect(
      deliverWebhookEvent(
        { url: "https://hooks.example.test/stockroom", secret: generateWebhookSecret(), orgId: orgA, event: storedEvent() },
        { post },
      ),
    ).rejects.toThrow(/503/);
  });
});

describe("queueing the publish pass", () => {
  it("sends one batch for the committed event ids and nothing when there are none", async () => {
    const sent: Array<{ body: unknown }> = [];
    const bindings: { EVENTS_QUEUE?: EventQueueSender } = {
      EVENTS_QUEUE: { sendBatch: async (messages) => { sent.push(...messages); return undefined; } },
    };
    const tenant = { orgId: orgA, userId: userA };

    await enqueueBusinessEvents(bindings, tenant, []);
    expect(sent).toHaveLength(0);

    await enqueueBusinessEvents(bindings, tenant, [orderEventId, secondEventId]);
    expect(sent).toHaveLength(1);
    const body = sent[0]?.body as { tenant: { orgId: string; userId: string }; eventIds: string[] };
    expect(body.tenant).toMatchObject({ orgId: orgA, userId: userA });
    expect(body.eventIds).toEqual([orderEventId, secondEventId]);
  });

  it("logs a failed send instead of pretending the events were published", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bindings: { EVENTS_QUEUE?: EventQueueSender } = {
      EVENTS_QUEUE: { sendBatch: async () => { throw new Error("queue unavailable"); } },
    };

    await expect(
      enqueueBusinessEvents(bindings, { orgId: orgA, userId: userA }, [orderEventId]),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it("refuses a publish message without a tenant envelope or with loose fields", () => {
    const valid = publishMessage(orgA, [orderEventId]);
    expect(eventPublishMessageSchema.safeParse(valid).success).toBe(true);

    expect(eventPublishMessageSchema.safeParse({ eventIds: [orderEventId] }).success).toBe(false);
    expect(eventPublishMessageSchema.safeParse({ ...valid, orgId: orgA }).success).toBe(false);
    expect(eventPublishMessageSchema.safeParse({ ...valid, eventIds: ["not-a-uuid"] }).success).toBe(false);
    expect(eventPublishMessageSchema.safeParse({ ...valid, eventIds: [] }).success).toBe(false);
    expect(
      eventPublishMessageSchema.safeParse({
        ...valid,
        tenant: { orgId: orgA, userId: userA, requestId: "request-1", role: "admin" },
      }).success,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------

function publishMessage(orgId: string, eventIds: string[]) {
  return { tenant: { orgId, userId: userA, requestId: "request-1" }, eventIds };
}

function storedEvent(): StoredEventRow {
  return {
    eventId: orderEventId,
    eventType: "order.created",
    occurredAt: "2026-12-20T09:00:00.000Z",
    payload: { orderId: "9001" } as StoredEventRow["payload"],
  };
}

/**
 * The queue consumer with its infrastructure replaced: the route comes from
 * the message's own company, membership is whatever the test needs, and the
 * database is the in-memory event fake.
 */
function queueHarness(state: FakeEventState, options: { role?: string | null } = {}) {
  const db = createFakeEventDatabase(state);
  const delivered: StoredEventRow[] = [];
  const deps: EventQueueDeps = {
    resolveRoute: async (_database, orgId) => ({ orgId, tier: "shared", databaseBindingName: null }),
    lookupRole: async () => (options.role === undefined ? "admin" : options.role),
    withDatabase: (_route, _bindings, work) => work(db.client),
    deliver: async (input) => { delivered.push(input.event); },
  };
  const bindings = {
    AUTH_DB: {} as D1Database,
    HYPERDRIVE: { connectionString: "mock://unused" },
  };
  return { db, delivered, deps, bindings };
}

/** An independent HMAC-SHA256, so the signature is checked, not just read back. */
async function hmacBase64(secret: string, message: string): Promise<string> {
  const binary = atob(secret);
  const key = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) key[index] = binary.charCodeAt(index);
  const signature = await crypto.subtle.sign(
    "HMAC",
    await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    new TextEncoder().encode(message),
  );
  let binarySignature = "";
  for (const byte of new Uint8Array(signature)) binarySignature += String.fromCharCode(byte);
  return btoa(binarySignature);
}
