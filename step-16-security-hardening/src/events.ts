import { safeLogError } from "./redaction";
import type { Client } from "pg";
import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "./tenant";
import { hasNoControlChars, isUuidText } from "./input-primitives";

/**
 * MCP Events for this server: what an event is, where it is written, and how
 * a subscriber receives it.
 *
 * Two rules shape everything below.
 *
 * 1. An event is written in the SAME tenant transaction as the change that
 *    caused it (the transactional outbox), so an order and its `order.created`
 *    event commit or roll back together. Nothing is announced before it is
 *    committed, and nothing committed is lost if the later queue send fails:
 *    the row stays in `business_events` with `published_at` null, where
 *    `list_recent_events` can still show it.
 * 2. Payloads are small facts and IDs, never full records and never personal
 *    data beyond a customer's display name. A model that needs more calls the
 *    normal read tools (`list_orders`, `get_sales_summary`), which are scoped
 *    to the same company.
 *
 * Why subscriptions live in two places: a per-user Durable Object holds the
 * user's own subscription and cursor (private, atomic for one user), while the
 * `event_subscriptions` table is the company-wide fanout index a delivery pass
 * can enumerate — Durable Object instances cannot be listed. A single company
 * "event hub" object would centralise fanout but become one hot object shared
 * by every member, so the work is split: the table answers "who should receive
 * this?", the object answers "what did this user subscribe to and ack?".
 */

export const eventTypeNames = ["order.created", "sales.threshold_reached"] as const;
export type EventTypeName = (typeof eventTypeNames)[number];

export const deliveryModes = ["poll", "push", "webhook"] as const;
export type DeliveryMode = (typeof deliveryModes)[number];

/** Where the business change came from; stored on the event for audit/debugging. */
export const eventSources = ["create_order", "submit_draft", "bulk_import"] as const;
export type EventSource = (typeof eventSources)[number];

/**
 * `order.created`
 *
 * Meaning: one order was committed for this company (from `create_order`,
 * `submit_draft`, or a bulk import row). It is written in the same transaction
 * as the order, so the event exists only when the order exists.
 *
 * Small, actionable payload: just the facts a subscriber needs to react — which
 * order, when it was placed, how many lines it has, its total, and which
 * customer it belongs to. No line items, prices per line, or personal data
 * beyond the customer's display name. A client that needs the full order calls
 * the normal read tools (`list_orders`) scoped to the same company.
 */
export const orderCreatedPayloadSchema = z.object({
  /** The new order's ID (use with `list_orders` / order tools for full details). */
  orderId: z.string(),
  /** Business date of the order (YYYY-MM-DD). */
  orderDate: z.string(),
  /** Number of line items on the order, so a client can gauge size without loading lines. */
  lineCount: z.number().int(),
  /** Order total as a decimal string (matches the company's currency). */
  total: z.string(),
  /** Three-letter currency code for `total`. */
  currency: z.string(),
  /** The customer the order belongs to (ID for follow-up lookups, name for display). */
  customer: z.object({ id: z.string(), name: z.string() }),
}).strict();
export type OrderCreatedPayload = z.infer<typeof orderCreatedPayloadSchema>;

/**
 * `sales.threshold_reached`
 *
 * Meaning: this company's month-to-date sales total crossed its configured
 * `salesThreshold` for the order's month. It is emitted once per company,
 * month, and threshold value (enforced by `event_threshold_marks` + dedupe key),
 * so the same crossing is never announced twice even if more orders follow.
 *
 * Small, actionable payload: the month, the total at the point of the crossing,
 * the threshold that was crossed, the currency, and the order that triggered
 * the check. No order list or customer details. A client can raise an alert or
 * show a banner, then call `get_sales_summary` for the full picture.
 */
export const salesThresholdReachedPayloadSchema = z.object({
  /** The sales month that crossed the threshold (YYYY-MM). */
  month: z.string().regex(/^\d{4}-\d{2}$/),
  /** Month-to-date sales total at the time of the crossing, as a decimal string. */
  totalSales: z.string(),
  /** The configured threshold that was crossed, as a decimal string. */
  threshold: z.string(),
  /** Three-letter currency code for `totalSales` / `threshold`. */
  currency: z.string(),
  /** The order whose commit triggered this threshold check. */
  triggerOrderId: z.string(),
}).strict();
export type SalesThresholdReachedPayload = z.infer<typeof salesThresholdReachedPayloadSchema>;

export const eventPayloadSchema = z.union([orderCreatedPayloadSchema, salesThresholdReachedPayloadSchema]);

export const businessEventSchema = z.object({
  eventId: z.string().uuid(),
  eventType: z.enum(eventTypeNames),
  occurredAt: z.string(),
  orgId: z.string().min(1),
  source: z.enum(eventSources),
  actorUserId: z.string().min(1),
  dedupeKey: z.string().min(1).max(300),
  payload: eventPayloadSchema,
  schemaVersion: z.literal(1),
}).strict();

export type BusinessEvent = z.infer<typeof businessEventSchema>;

/** One business fact, one key: replaying the write cannot emit a second event. */
export function orderCreatedDedupeKey(orderId: string): string {
  return `order.created:${orderId}`;
}

export function thresholdDedupeKey(month: string, threshold: string): string {
  return `sales.threshold_reached:${month}:${threshold}`;
}

export type EventEmissionContext = {
  orgId: string;
  /** The verified user whose action caused the event; never taken from input. */
  actorUserId: string;
  source: EventSource;
};

export type OrderCreatedFacts = {
  orderId: string;
  orderDate: string;
  lineCount: number;
  total: string;
  customerId: string;
  customerName: string;
};

/**
 * Insert one outbox row inside the caller's transaction. Returns the stored
 * event ID whether the row was new or already existed, so a caller may
 * (re-)queue publishing of an event that a previous attempt failed to queue.
 */
export async function insertBusinessEvent(
  client: Client,
  orgId: string,
  event: Omit<BusinessEvent, "orgId">,
): Promise<{ eventId: string; created: boolean }> {
  const inserted = await client.query<{ event_id: string }>(
    `INSERT INTO public.business_events
       (org_id, event_id, event_type, dedupe_key, occurred_at, actor_user_id, source, payload, schema_version)
     VALUES ($1, $2::uuid, $3, $4, $5::timestamptz, $6, $7, $8::jsonb, 1)
     ON CONFLICT (org_id, event_type, dedupe_key) DO NOTHING
     RETURNING event_id::text`,
    [
      orgId,
      event.eventId,
      event.eventType,
      event.dedupeKey,
      event.occurredAt,
      event.actorUserId,
      event.source,
      JSON.stringify(event.payload),
    ],
  );
  const created = inserted.rows[0];
  if (created) return { eventId: created.event_id, created: true };

  const existing = await client.query<{ event_id: string }>(
    "SELECT event_id::text FROM public.business_events WHERE org_id = $1 AND event_type = $2 AND dedupe_key = $3",
    [orgId, event.eventType, event.dedupeKey],
  );
  const eventId = existing.rows[0]?.event_id;
  if (!eventId) throw new Error("The event could not be read back after an idempotent insert.");
  return { eventId, created: false };
}

function monthWindow(orderDate: string): { month: string; from: string; to: string } {
  const year = Number(orderDate.slice(0, 4));
  const month = Number(orderDate.slice(5, 7));
  const monthLabel = orderDate.slice(0, 7);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    month: monthLabel,
    from: `${monthLabel}-01`,
    to: `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`,
  };
}

/**
 * Record the events caused by one committed order, in the same transaction
 * that wrote the order: always `order.created`, and `sales.threshold_reached`
 * only on the first order that crosses the configured threshold for its month.
 * Returns the event IDs to publish after the transaction commits.
 */
export async function recordOrderCreated(
  client: Client,
  ctx: EventEmissionContext,
  order: OrderCreatedFacts,
): Promise<string[]> {
  const eventIds: string[] = [];
  const occurredAt = new Date().toISOString();

  const settings = await client.query<{ currency: string | null; sales_threshold: string | null }>(
    "SELECT currency, sales_threshold::text FROM public.company_settings WHERE org_id = $1",
    [ctx.orgId],
  );
  const currency = settings.rows[0]?.currency?.trim() || "USD";
  const thresholdText = settings.rows[0]?.sales_threshold ?? null;

  const orderEvent: BusinessEvent = {
    eventId: crypto.randomUUID(),
    eventType: "order.created",
    occurredAt,
    orgId: ctx.orgId,
    source: ctx.source,
    actorUserId: ctx.actorUserId,
    dedupeKey: orderCreatedDedupeKey(order.orderId),
    payload: {
      orderId: order.orderId,
      orderDate: order.orderDate,
      lineCount: order.lineCount,
      total: order.total,
      currency,
      customer: { id: order.customerId, name: order.customerName },
    },
    schemaVersion: 1,
  };
  const orderInsert = await insertBusinessEvent(client, ctx.orgId, orderEvent);
  eventIds.push(orderInsert.eventId);

  // No threshold configured, or a threshold that can never be reached: only
  // `order.created` applies. `thresholdText` stays a string from here on, so
  // the dedupe key below cannot be built from null.
  if (thresholdText === null) return eventIds;
  const threshold = Number(thresholdText);
  if (!(threshold > 0) || !Number.isFinite(threshold)) return eventIds;

  const window = monthWindow(order.orderDate);
  const totals = await client.query<{ total: string }>(
    `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::numeric(18, 2)::text AS total
       FROM public.orders o
       JOIN public.order_items i USING (org_id, order_id)
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`,
    [ctx.orgId, window.from, window.to],
  );
  const totalSales = Number(totals.rows[0]?.total ?? 0);
  if (!Number.isFinite(totalSales) || totalSales < threshold) return eventIds;

  // The mark is the once-only switch: its primary key makes a second crossing
  // of the same month and threshold insert nothing, so the outbox gains one
  // row for the crossing and none for the orders that follow it.
  const thresholdEventId = crypto.randomUUID();
  const mark = await client.query<{ event_id: string }>(
    `INSERT INTO public.event_threshold_marks
       (org_id, event_type, period_month, threshold_value, event_id)
     VALUES ($1, 'sales.threshold_reached', $2::date, $3::numeric, $4::uuid)
     ON CONFLICT (org_id, event_type, period_month, threshold_value) DO NOTHING
     RETURNING event_id::text`,
    [ctx.orgId, window.from, thresholdText, thresholdEventId],
  );
  if (!mark.rows[0]) return eventIds;

  await insertBusinessEvent(client, ctx.orgId, {
    eventId: thresholdEventId,
    eventType: "sales.threshold_reached",
    occurredAt,
    source: ctx.source,
    actorUserId: ctx.actorUserId,
    dedupeKey: thresholdDedupeKey(window.month, thresholdText),
    payload: {
      month: window.month,
      totalSales: totalSales.toFixed(2),
      threshold: Number(thresholdText).toFixed(2),
      currency,
      triggerOrderId: order.orderId,
    },
    schemaVersion: 1,
  });
  eventIds.push(thresholdEventId);
  return eventIds;
}

export const listRecentEventsInputSchema = z.object({
  eventTypes: z.array(z.enum(eventTypeNames)).min(1).max(eventTypeNames.length).optional()
    .describe("Only return these event types; omitted means both"),
  limit: z.number().int().min(1).max(50).default(20)
    .describe("How many events to return, newest first; defaults to 20"),
  cursor: z.string().min(1).max(512).optional()
    .describe("Opaque nextCursor from a previous call; page one omits it"),
}).strict();

export type ListRecentEventsInput = z.infer<typeof listRecentEventsInputSchema>;

type EventCursorPayload = {
  orgId: string;
  occurredAt: string;
  eventId: string;
  types: string;
};

function encodeEventCursor(payload: EventCursorPayload): string {
  return btoa(JSON.stringify(payload)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * The cursor carries the company it was issued for and the exact filter it
 * belongs to, so a cursor from another company or another filter is refused
 * instead of silently paging the wrong rows.
 */
function decodeEventCursor(cursor: string, orgId: string, types: string[]): EventCursorPayload {
  try {
    const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="))) as Partial<EventCursorPayload>;
    if (
      typeof payload.orgId !== "string" || payload.orgId !== orgId ||
      typeof payload.occurredAt !== "string"
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(payload.occurredAt)
        || !Number.isFinite(Date.parse(payload.occurredAt)) ||
      typeof payload.eventId !== "string" || !isUuidText(payload.eventId) ||
      payload.types !== JSON.stringify(types)
    ) throw new Error("invalid cursor");
    return payload as EventCursorPayload;
  } catch {
    throw new RangeError("The cursor is invalid or does not match these event types. Start again without a cursor.");
  }
}

export type RecentEvent = {
  eventId: string;
  eventType: EventTypeName;
  occurredAt: string;
  payload: OrderCreatedPayload | SalesThresholdReachedPayload;
};

/**
 * The fallback delivery surface: newest events for one company, newest first,
 * with an opaque cursor. Every client can use it, whether or not it supports
 * the MCP Events extension.
 */
export async function listRecentEvents(
  client: Client,
  orgId: string,
  input: ListRecentEventsInput,
): Promise<{ events: RecentEvent[]; nextCursor: string | null }> {
  listRecentEventsInputSchema.parse(input);
  // Omitted means "both types". The cursor stores the resolved list, so a page
  // one without filters and page two naming the same types stay compatible.
  const types = input.eventTypes ? [...input.eventTypes] : [...eventTypeNames];
  const values: unknown[] = [orgId, types];
  const clauses = ["org_id = $1", "event_type = ANY($2::text[])"];
  const add = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };

  if (input.cursor) {
    const cursor = decodeEventCursor(input.cursor, orgId, types);
    clauses.push(`(occurred_at, event_id) < (${add(cursor.occurredAt)}::timestamptz, ${add(cursor.eventId)}::uuid)`);
  }
  const limitParam = add(input.limit + 1);
  const result = await client.query<{
    event_id: string;
    event_type: EventTypeName;
    occurred_at: Date | string;
    payload: RecentEvent["payload"];
  }>(
    `SELECT event_id::text, event_type, occurred_at, payload
       FROM public.business_events
      WHERE ${clauses.join(" AND ")}
      ORDER BY occurred_at DESC, event_id DESC
      LIMIT ${limitParam}`,
    values,
  );

  const hasMore = result.rows.length > input.limit;
  const rows = result.rows.slice(0, input.limit);
  const last = rows.at(-1);
  const events: RecentEvent[] = rows.map((row) => ({
    eventId: row.event_id,
    eventType: row.event_type,
    occurredAt: new Date(row.occurred_at).toISOString(),
    payload: row.payload,
  }));
  const nextCursor = hasMore && last
    ? encodeEventCursor({
      orgId,
      occurredAt: new Date(last.occurred_at).toISOString(),
      eventId: last.event_id,
      types: JSON.stringify(types),
    })
    : null;
  return { events, nextCursor };
}

// ---------------------------------------------------------------------------
// Subscriptions (the company fanout index)
// ---------------------------------------------------------------------------

export const MAX_ACTIVE_SUBSCRIPTIONS_PER_USER = 50;

export const subscribeToEventsInputSchema = z.object({
  eventType: z.enum(eventTypeNames)
    .describe("Which event this subscription wants"),
  deliveryMode: z.enum(deliveryModes)
    .describe("poll: read with list_recent_events; webhook: POST to your URL; push: reserved for connected clients"),
  webhookUrl: z.string().max(500).optional()
    .describe("Required for webhook mode: an https URL that accepts POST deliveries"),
  cursor: z.string().uuid().optional()
    .describe("An eventId to resume from, or omit to start from now"),
}).strict().refine(
  (value) => (value.deliveryMode === "webhook") === (value.webhookUrl !== undefined),
  { message: "webhookUrl is required for webhook mode and not allowed for poll or push.", path: ["webhookUrl"] },
).superRefine((value, ctx) => {
  if (value.webhookUrl === undefined) return;
  const rejection = validateWebhookUrl(value.webhookUrl);
  if (rejection) {
    ctx.addIssue({ code: "custom", path: ["webhookUrl"], message: rejection });
  }
});

export type SubscribeToEventsInput = z.infer<typeof subscribeToEventsInputSchema>;

export const unsubscribeFromEventsInputSchema = z.object({
  subscriptionId: z.string().uuid()
    .describe("The subscriptionId returned by subscribe_to_events"),
}).strict();

export type UnsubscribeFromEventsInput = z.infer<typeof unsubscribeFromEventsInputSchema>;

/** One row of `list_event_subscriptions`, for the model to show the user. */
export const eventSubscriptionViewSchema = z.object({
  subscriptionId: z.string().uuid(),
  eventType: z.enum(eventTypeNames),
  deliveryMode: z.enum(deliveryModes),
  webhookUrl: z.string().nullable(),
  active: z.boolean(),
  createdAt: z.string(),
  lastAckedEventId: z.string().nullable(),
});

export type EventSubscriptionView = z.infer<typeof eventSubscriptionViewSchema>;

export type SubscriptionRecord = {
  eventType: EventTypeName;
  deliveryMode: DeliveryMode;
  webhookUrl?: string;
  cursor?: string;
};

export type SubscriptionTarget = {
  subscriptionId: string;
  userId: string;
  eventType: EventTypeName;
  deliveryMode: DeliveryMode;
  webhookUrl: string | null;
  webhookSecret: string | null;
};

export function generateWebhookSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Add or reactivate one subscription for this user and company. Returns the
 * secret only when the row is new, so a re-subscribe never shows it twice.
 */
export async function upsertEventSubscription(
  client: Client,
  input: {
    orgId: string;
    userId: string;
    eventType: EventTypeName;
    deliveryMode: DeliveryMode;
    webhookUrl: string | null;
    webhookSecret: string | null;
    cursor: string | null;
  },
): Promise<{ subscriptionId: string; created: boolean; webhookSecret: string | null }> {
  // Server-side validation as well as the tool schema, so non-tool callers
  // cannot store a webhook URL that delivery would have to reject later.
  if (input.webhookUrl !== null) {
    if (input.webhookUrl.length > 500) throw new RangeError("The webhook URL must be 500 characters or fewer.");
    const rejection = validateWebhookUrl(input.webhookUrl);
    if (rejection) throw new RangeError(rejection);
  }
  if (input.cursor !== null && !isUuidText(input.cursor)) {
    throw new RangeError("cursor must be an event UUID.");
  }
  if (input.webhookSecret !== null && input.webhookSecret.length > 200) {
    throw new RangeError("webhookSecret is too long.");
  }

  const existing = await client.query<{ subscription_id: string; active: boolean }>(
    `SELECT subscription_id::text, active
       FROM public.event_subscriptions
      WHERE org_id = $1 AND user_id = $2 AND event_type = $3 AND delivery_mode = $4
        AND endpoint_key = $5`,
    [input.orgId, input.userId, input.eventType, input.deliveryMode, input.webhookUrl ?? ""],
  );
  const found = existing.rows[0];

  // Only count the cap when this call would add or reactivate an active row.
  // Locking this user's active subscription rows serializes concurrent
  // subscribes from the same user, so two parallel calls cannot both pass at 49.
  if (!found || !found.active) {
    const activeRows = await client.query<{ subscription_id: string }>(
      `SELECT subscription_id::text
         FROM public.event_subscriptions
        WHERE org_id = $1 AND user_id = $2 AND active = true
        FOR UPDATE`,
      [input.orgId, input.userId],
    );
    if (activeRows.rows.length >= MAX_ACTIVE_SUBSCRIPTIONS_PER_USER) {
      throw new RangeError(
        `You already have ${MAX_ACTIVE_SUBSCRIPTIONS_PER_USER} active event subscriptions in this company (the maximum). Unsubscribe from an unused one before adding another.`,
      );
    }
  }

  if (found) {
    await client.query(
      `UPDATE public.event_subscriptions
          SET active = true,
              last_acked_event_id = coalesce($3::uuid, last_acked_event_id),
              updated_at = now()
        WHERE org_id = $1 AND subscription_id = $2::uuid`,
      [input.orgId, found.subscription_id, input.cursor],
    );
    return { subscriptionId: found.subscription_id, created: false, webhookSecret: null };
  }

  const inserted = await client.query<{ subscription_id: string; webhook_secret: string | null }>(
    `INSERT INTO public.event_subscriptions
       (org_id, subscription_id, user_id, event_type, delivery_mode, webhook_url, webhook_secret, last_acked_event_id)
     VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8::uuid)
     RETURNING subscription_id::text, webhook_secret`,
    [
      input.orgId,
      crypto.randomUUID(),
      input.userId,
      input.eventType,
      input.deliveryMode,
      input.webhookUrl,
      input.webhookSecret,
      input.cursor,
    ],
  );
  const row = inserted.rows[0];
  if (!row) throw new Error("The subscription could not be saved.");
  return { subscriptionId: row.subscription_id, created: true, webhookSecret: row.webhook_secret };
}

/** Deactivate one subscription of this user; another company's ID matches nothing. */
export async function removeEventSubscription(
  client: Client,
  orgId: string,
  userId: string,
  subscriptionId: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE public.event_subscriptions
        SET active = false, updated_at = now()
      WHERE org_id = $1 AND user_id = $2 AND subscription_id = $3::uuid AND active = true
      RETURNING subscription_id::text`,
    [orgId, userId, subscriptionId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * One user's rows from the fanout index, for `list_event_subscriptions`. RLS
 * plus the explicit `user_id` filter means another company's or another user's
 * subscriptions can never appear here.
 */
export async function listEventSubscriptionRows(
  client: Client,
  orgId: string,
  userId: string,
): Promise<EventSubscriptionView[]> {
  const result = await client.query<{
    subscription_id: string;
    event_type: EventTypeName;
    delivery_mode: DeliveryMode;
    webhook_url: string | null;
    active: boolean;
    created_at: Date | string;
    last_acked_event_id: string | null;
  }>(
    `SELECT subscription_id::text, event_type, delivery_mode, webhook_url, active, created_at, last_acked_event_id::text
       FROM public.event_subscriptions
      WHERE org_id = $1 AND user_id = $2
      ORDER BY created_at, subscription_id`,
    [orgId, userId],
  );
  return result.rows.map((row) => ({
    subscriptionId: row.subscription_id,
    eventType: row.event_type,
    deliveryMode: row.delivery_mode,
    webhookUrl: row.webhook_url,
    active: row.active,
    createdAt: new Date(row.created_at).toISOString(),
    lastAckedEventId: row.last_acked_event_id,
  }));
}

// ---------------------------------------------------------------------------
// Publishing (used by the queue consumer)
// ---------------------------------------------------------------------------

export type StoredEventRow = {
  eventId: string;
  eventType: EventTypeName;
  occurredAt: string;
  payload: OrderCreatedPayload | SalesThresholdReachedPayload;
};

export type PublishPlan = {
  events: StoredEventRow[];
  subscriptions: SubscriptionTarget[];
  /** subscriptionId -> event IDs already recorded, so a redelivery is a no-op. */
  alreadyRecorded: Map<string, Set<string>>;
};

export async function loadPublishPlan(
  client: Client,
  orgId: string,
  eventIds: string[],
): Promise<PublishPlan> {
  const events = await client.query<{
    event_id: string;
    event_type: EventTypeName;
    occurred_at: Date | string;
    payload: StoredEventRow["payload"];
  }>(
    `SELECT event_id::text, event_type, occurred_at, payload
       FROM public.business_events
      WHERE org_id = $1 AND event_id = ANY($2::uuid[])
      ORDER BY occurred_at, event_id`,
    [orgId, eventIds],
  );

  const eventTypes = [...new Set(events.rows.map((row) => row.event_type))];
  const subscriptions = eventTypes.length === 0
    ? { rows: [] as SubscriptionTargetRow[] }
    : await client.query<SubscriptionTargetRow>(
      `SELECT subscription_id::text, user_id, event_type, delivery_mode, webhook_url, webhook_secret
         FROM public.event_subscriptions
        WHERE org_id = $1 AND active = true AND event_type = ANY($2::text[])`,
      [orgId, eventTypes],
    );

  const subscriptionIds = subscriptions.rows.map((row) => row.subscription_id);
  const recorded = subscriptionIds.length === 0
    ? { rows: [] as { subscription_id: string; event_id: string }[] }
    : await client.query<{ subscription_id: string; event_id: string }>(
      `SELECT subscription_id::text, event_id::text
         FROM public.event_deliveries
        WHERE org_id = $1 AND subscription_id = ANY($2::uuid[]) AND event_id = ANY($3::uuid[])`,
      [orgId, subscriptionIds, eventIds],
    );

  const alreadyRecorded = new Map<string, Set<string>>();
  for (const row of recorded.rows) {
    const set = alreadyRecorded.get(row.subscription_id) ?? new Set<string>();
    set.add(row.event_id);
    alreadyRecorded.set(row.subscription_id, set);
  }

  return {
    events: events.rows.map((row) => ({
      eventId: row.event_id,
      eventType: row.event_type,
      occurredAt: new Date(row.occurred_at).toISOString(),
      payload: row.payload,
    })),
    subscriptions: subscriptions.rows.map((row) => ({
      subscriptionId: row.subscription_id,
      userId: row.user_id,
      eventType: row.event_type,
      deliveryMode: row.delivery_mode,
      webhookUrl: row.webhook_url,
      webhookSecret: row.webhook_secret,
    })),
    alreadyRecorded,
  };
}

type SubscriptionTargetRow = {
  subscription_id: string;
  user_id: string;
  event_type: EventTypeName;
  delivery_mode: DeliveryMode;
  webhook_url: string | null;
  webhook_secret: string | null;
};

/**
 * Record a completed delivery. The unique key makes a repeat insert a no-op,
 * which is what turns at-least-once queue delivery into exactly-once for the
 * subscriber. Only a finished attempt belongs here, never a failed one the
 * queue is about to retry.
 */
export async function recordEventDelivery(
  client: Client,
  input: {
    orgId: string;
    subscriptionId: string;
    eventId: string;
    status: "delivered" | "failed";
    lastError?: string;
  },
): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO public.event_deliveries
       (org_id, event_id, subscription_id, status, last_error)
     VALUES ($1, $2::uuid, $3::uuid, $4, $5)
     ON CONFLICT (org_id, subscription_id, event_id) DO NOTHING
     RETURNING subscription_id::text`,
    [input.orgId, input.eventId, input.subscriptionId, input.status, input.lastError ?? null],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Stop delivering to a subscription whose member or endpoint is no longer usable. */
export async function deactivateEventSubscription(
  client: Client,
  orgId: string,
  subscriptionId: string,
): Promise<void> {
  await client.query(
    `UPDATE public.event_subscriptions
        SET active = false, updated_at = now()
      WHERE org_id = $1 AND subscription_id = $2::uuid`,
    [orgId, subscriptionId],
  );
}

/** Mark the publish pass complete. Runs only after every delivery succeeded. */
export async function markEventsPublished(client: Client, orgId: string, eventIds: string[]): Promise<void> {
  await client.query(
    `UPDATE public.business_events
        SET published_at = coalesce(published_at, now()),
            publish_attempts = publish_attempts + 1,
            last_error = NULL
      WHERE org_id = $1 AND event_id = ANY($2::uuid[])`,
    [orgId, eventIds],
  );
}

/**
 * Record that publishing gave up. The outbox row is evidence, so it stays
 * unpublished with the reason attached instead of being deleted.
 */
export async function markEventsPublishFailed(
  client: Client,
  orgId: string,
  eventIds: string[],
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE public.business_events
        SET publish_attempts = publish_attempts + 1,
            last_error = $3
      WHERE org_id = $1 AND event_id = ANY($2::uuid[])`,
    [orgId, eventIds, reason.slice(0, 500)],
  );
}

// ---------------------------------------------------------------------------
// Webhook endpoint safety and signing
// ---------------------------------------------------------------------------

function isIpv4(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Block an address literal that could reach this Worker's own network. Names
 * cannot be checked here — Workers has no DNS lookup — so the endpoint must
 * also be reachable over https from the public internet; redirects are never
 * followed, which is what stops a public host bouncing us to an internal one.
 */
function blockedIpReason(hostname: string): string | null {
  const address = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;

  if (isIpv4(address)) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    if (a === 0) return "0.0.0.0/8 is reserved";
    if (a === 10) return "private range10.0.0.0/8";
    if (a === 127) return "loopback 127.0.0.0/8";
    if (a === 169 && b === 254) return "link-local 169.254.0.0/16";
    if (a === 172 && b >= 16 && b <= 31) return "private range 172.16.0.0/12";
    if (a === 192 && b === 168) return "private range 192.168.0.0/16";
    if (a === 100 && b >= 64 && b <= 127) return "carrier-grade NAT 100.64.0.0/10";
    if (a >= 224) return "multicast or reserved address";
    return null;
  }

  if (address.includes(":")) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return "loopback address";
    if (lower.startsWith("fc") || lower.startsWith("fd")) return "unique-local address";
    if (/^fe[89ab]/.test(lower)) return "link-local address";
    if (lower.startsWith("ff")) return "multicast address";
    const mapped = /^::ffff:(\d{1,3}(\.\d{1,3}){3})$/.exec(lower);
    if (mapped?.[1]) return blockedIpReason(mapped[1]);
    return null;
  }

  return null;
}

/**
 * Validate a webhook endpoint before it is stored and again before every
 * delivery. Returns null when the URL is acceptable, or a short reason.
 */
export function validateWebhookUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The webhook URL is not a valid URL.";
  }
  if (url.protocol !== "https:") return "The webhook URL must start with https://.";
  if (url.username || url.password) return "The webhook URL must not contain credentials.";
  if (!url.hostname) return "The webhook URL must contain a host.";

  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return "The webhook URL must not point at a local or internal host.";
  }
  const blocked = blockedIpReason(host);
  if (blocked) return `The webhook URL must not point at a ${blocked}.`;
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// Typed as `Uint8Array<ArrayBuffer>` (not the default `ArrayBufferLike`) so
// the value is accepted as a BufferSource by crypto.subtle.importKey.
function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * Standard Webhooks-style signature: HMAC-SHA256 over
 * `<webhook-id>.<webhook-timestamp>.<body>`, so the receiver can verify the
 * body was not changed and belongs to this event ID.
 */
export async function signWebhookDelivery(input: {
  secret: string;
  eventId: string;
  timestamp: number;
  body: string;
}): Promise<Record<string, string>> {
  const key = await crypto.subtle.importKey(
    "raw",
    base64ToBytes(input.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = new TextEncoder().encode(`${input.eventId}.${input.timestamp}.${input.body}`);
  const signature = bytesToBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, message)));
  return {
    "content-type": "application/json",
    "user-agent": "stockroom-events/1.0",
    "webhook-id": input.eventId,
    "webhook-timestamp": String(input.timestamp),
    "webhook-signature": `v1=${signature}`,
  };
}

export const WEBHOOK_TIMEOUT_MS = 5_000;

/**
 * POST one event to a subscriber's endpoint. A non-2xx status or a timeout
 * throws, so the queue retries the message; the receiver deduplicates with the
 * event ID, which is why at-least-once delivery is safe.
 */
export async function deliverWebhookEvent(
  input: {
    url: string;
    secret: string;
    orgId: string;
    event: StoredEventRow;
  },
  deps: { post: typeof fetch } = { post: fetch },
): Promise<void> {
  const body = JSON.stringify({
    eventId: input.event.eventId,
    name: input.event.eventType,
    timestamp: input.event.occurredAt,
    tenant: { orgId: input.orgId },
    data: input.event.payload,
    cursor: input.event.eventId,
  });
  const headers = await signWebhookDelivery({
    secret: input.secret,
    eventId: input.event.eventId,
    timestamp: Math.floor(Date.now() / 1000),
    body,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const response = await deps.post(input.url, {
      method: "POST",
      headers,
      body,
      // Never follow a redirect: a public endpoint must not bounce delivery
      // into this Worker's private network.
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`The webhook endpoint answered ${response.status}.`);
    }
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Queueing the publish pass
// ---------------------------------------------------------------------------

export type EventQueueSender = {
  sendBatch(messages: Array<{ body: unknown }>): Promise<unknown>;
};

/**
 * Ask the events queue to publish events that are already committed. Called
 * AFTER the transaction commits and never before; a failed send is logged,
 * not faked, because the outbox rows remain visible to `list_recent_events`.
 */
export async function enqueueBusinessEvents(
  bindings: { EVENTS_QUEUE?: EventQueueSender },
  tenant: Pick<TenantContext, "orgId" | "userId">,
  eventIds: string[],
): Promise<void> {
  if (eventIds.length === 0) return;
  try {
    await bindings.EVENTS_QUEUE?.sendBatch([{
      body: { tenant: createTenantEnvelope(tenant, crypto.randomUUID()), eventIds },
    }]);
  } catch (error) {
    safeLogError("Business events could not be queued; they stay unpublished in the outbox.", error);
  }
}
