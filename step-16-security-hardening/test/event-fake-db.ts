import type { Client } from "pg";

/**
 * An in-memory stand-in for the event tables (`business_events`,
 * `event_subscriptions`, `event_deliveries`, `event_threshold_marks`,
 * `company_settings`) plus the month-total query the threshold check runs.
 *
 * It matches SQL by shape, exactly like `import-fake-db.ts`, so the event code
 * can be tested without Postgres: outbox rows written in the caller's
 * transaction, the once-only threshold mark, delivery dedupe and tenant
 * scoping are all visible as plain JavaScript state.
 */

export type FakeBusinessEvent = {
  eventId: string;
  orgId: string;
  eventType: string;
  dedupeKey: string;
  occurredAt: string;
  actorUserId: string;
  source: string;
  payload: Record<string, unknown>;
  publishedAt: string | null;
  publishAttempts: number;
  lastError: string | null;
};

export type FakeSubscription = {
  subscriptionId: string;
  orgId: string;
  userId: string;
  eventType: string;
  deliveryMode: string;
  webhookUrl: string | null;
  webhookSecret: string | null;
  active: boolean;
  lastAckedEventId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type FakeDelivery = {
  orgId: string;
  subscriptionId: string;
  eventId: string;
  status: string;
  lastError: string | null;
};

export type FakeOrderForTotals = {
  orgId: string;
  orderDate: string;
  quantity: number;
  unitPrice: string;
};

export type FakeEventState = {
  /** Keyed `orgId|eventType|dedupeKey`, which is the unique outbox key. */
  events: Map<string, FakeBusinessEvent>;
  eventsById: Map<string, FakeBusinessEvent>;
  subscriptions: Map<string, FakeSubscription>;
  /** Keyed `orgId|subscriptionId|eventId`, the delivery dedupe key. */
  deliveries: Map<string, FakeDelivery>;
  /** Keyed `orgId|eventType|periodMonth|threshold`, the once-only switch. */
  thresholdMarks: Set<string>;
  settings: Map<string, { currency: string; salesThreshold: string | null }>;
  orders: Map<string, FakeOrderForTotals>;
  nextSubscriptionId: number;
};

export function createFakeEventState(): FakeEventState {
  return {
    events: new Map(),
    eventsById: new Map(),
    subscriptions: new Map(),
    deliveries: new Map(),
    thresholdMarks: new Set(),
    settings: new Map(),
    orders: new Map(),
    nextSubscriptionId: 1,
  };
}

export function seedCompanySettings(
  state: FakeEventState,
  orgId: string,
  settings: { currency?: string; salesThreshold?: string | null } = {},
): void {
  state.settings.set(orgId, {
    currency: settings.currency ?? "USD",
    salesThreshold: settings.salesThreshold ?? null,
  });
}

/** Add one order to the month-total query the threshold check runs. */
export function seedOrderTotal(state: FakeEventState, key: string, order: FakeOrderForTotals): void {
  state.orders.set(key, order);
}

export function seedEvent(
  state: FakeEventState,
  event: Pick<FakeBusinessEvent, "eventId" | "orgId" | "eventType" | "dedupeKey" | "occurredAt"> &
    Partial<FakeBusinessEvent>,
): FakeBusinessEvent {
  const stored: FakeBusinessEvent = {
    actorUserId: "user-1",
    source: "create_order",
    payload: {},
    publishedAt: null,
    publishAttempts: 0,
    lastError: null,
    ...event,
  };
  state.events.set(`${stored.orgId}|${stored.eventType}|${stored.dedupeKey}`, stored);
  state.eventsById.set(stored.eventId, stored);
  return stored;
}

export function seedSubscription(
  state: FakeEventState,
  input: Partial<FakeSubscription> &
    Pick<FakeSubscription, "orgId" | "userId" | "eventType" | "deliveryMode">,
): FakeSubscription {
  const subscriptionId = input.subscriptionId ?? `00000000-0000-4000-8000-${String(state.nextSubscriptionId++).padStart(12, "0")}`;
  const stored: FakeSubscription = {
    subscriptionId,
    webhookUrl: null,
    webhookSecret: null,
    active: true,
    lastAckedEventId: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...input,
  };
  state.subscriptions.set(subscriptionId, stored);
  return stored;
}

type QueryResult = { rows: Record<string, unknown>[]; rowCount: number };

const eventKey = (orgId: string, eventType: string, dedupeKey: string) => `${orgId}|${eventType}|${dedupeKey}`;
const deliveryKey = (orgId: string, subscriptionId: string, eventId: string) =>
  `${orgId}|${subscriptionId}|${eventId}`;

/** Newest first by (occurredAt, eventId), the order the real query uses. */
function newestFirst(a: FakeBusinessEvent, b: FakeBusinessEvent): number {
  if (a.occurredAt !== b.occurredAt) return a.occurredAt < b.occurredAt ? 1 : -1;
  return a.eventId < b.eventId ? 1 : -1;
}

export function createFakeEventDatabase(
  state: FakeEventState = createFakeEventState(),
  /** Shared with the caller's fake so one test can inspect every query. */
  queries: Array<{ sql: string; values: unknown[] }> = [],
) {

  async function query(sql: string, values: unknown[] = []): Promise<QueryResult> {
    queries.push({ sql, values });

    if (sql.includes("FROM public.company_settings")) {
      const orgId = String(values[0]);
      const settings = state.settings.get(orgId) ?? { currency: "USD", salesThreshold: null };
      return {
        rows: [{ currency: settings.currency, sales_threshold: settings.salesThreshold }],
        rowCount: 1,
      };
    }

    if (sql.includes("INSERT INTO public.business_events")) {
      const [orgId, eventId, eventType, dedupeKey, occurredAt, actorUserId, source, payload] = values as [
        string, string, string, string, string, string, string, string,
      ];
      const key = eventKey(orgId, eventType, dedupeKey);
      // ON CONFLICT DO NOTHING: a duplicate business fact adds no row, which is
      // what makes emitting an event twice harmless.
      if (state.events.has(key)) return { rows: [], rowCount: 0 };
      seedEvent(state, {
        eventId,
        orgId,
        eventType,
        dedupeKey,
        occurredAt,
        actorUserId,
        source,
        payload: JSON.parse(payload) as Record<string, unknown>,
      });
      return { rows: [{ event_id: eventId }], rowCount: 1 };
    }

    if (sql.includes("FROM public.business_events") && sql.includes("AND dedupe_key = $3")) {
      const [orgId, eventType, dedupeKey] = values as [string, string, string];
      const found = state.events.get(eventKey(orgId, eventType, dedupeKey));
      return found
        ? { rows: [{ event_id: found.eventId }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (sql.includes("FROM public.business_events") && sql.includes("event_id = ANY($2::uuid[])")) {
      const [orgId, eventIds] = values as [string, string[]];
      const wanted = new Set(eventIds);
      const rows = [...state.eventsById.values()]
        .filter((event) => event.orgId === orgId && wanted.has(event.eventId))
        .sort((left, right) => (left.occurredAt < right.occurredAt ? -1 : left.occurredAt > right.occurredAt ? 1 : left.eventId < right.eventId ? -1 : 1))
        .map((event) => ({
          event_id: event.eventId,
          event_type: event.eventType,
          occurred_at: event.occurredAt,
          payload: event.payload,
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("FROM public.business_events") && sql.includes("ORDER BY occurred_at DESC")) {
      const orgId = String(values[0]);
      const types = values[1] as string[];
      const limit = Number(values[values.length - 1]);
      const hasCursor = sql.includes("(occurred_at, event_id) <");
      const cursorAt = hasCursor ? String(values[2]) : null;
      const cursorId = hasCursor ? String(values[3]) : null;

      const rows = [...state.eventsById.values()]
        .filter((event) => event.orgId === orgId && types.includes(event.eventType))
        .filter((event) => {
          if (!cursorAt || !cursorId) return true;
          if (event.occurredAt !== cursorAt) return event.occurredAt < cursorAt;
          return event.eventId < cursorId;
        })
        .sort(newestFirst)
        .slice(0, limit)
        .map((event) => ({
          event_id: event.eventId,
          event_type: event.eventType,
          occurred_at: event.occurredAt,
          payload: event.payload,
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("UPDATE public.business_events") && sql.includes("publish_attempts = publish_attempts + 1")) {
      const [orgId, eventIds, reason] = values as [string, string[], string | undefined];
      for (const eventId of eventIds) {
        const event = state.eventsById.get(eventId);
        if (!event || event.orgId !== orgId) continue;
        event.publishAttempts += 1;
        if (reason === undefined) {
          event.publishedAt ??= "2026-12-20T00:03:00.000Z";
          event.lastError = null;
        } else {
          event.lastError = reason;
        }
      }
      return { rows: [], rowCount: eventIds.length };
    }

    if (sql.includes("coalesce(sum(i.quantity * i.unit_price)")) {
      const [orgId, from, to] = values as [string, string, string];
      const total = [...state.orders.values()]
        .filter((order) => order.orgId === orgId && order.orderDate >= from && order.orderDate < to)
        .reduce((sum, order) => sum + Number(order.unitPrice) * order.quantity, 0);
      return { rows: [{ total: total.toFixed(2) }], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO public.event_threshold_marks")) {
      const [orgId, periodMonth, thresholdValue, eventId] = values as [string, string, string, string];
      const key = `${orgId}|sales.threshold_reached|${periodMonth}|${thresholdValue}`;
      // The primary key is the once-only switch: a second crossing inserts
      // nothing, so `RETURNING` comes back empty and no event is written.
      if (state.thresholdMarks.has(key)) return { rows: [], rowCount: 0 };
      state.thresholdMarks.add(key);
      return { rows: [{ event_id: eventId }], rowCount: 1 };
    }

    if (
      sql.includes("FROM public.event_subscriptions") &&
      sql.includes("endpoint_key = $5") &&
      sql.includes("SELECT subscription_id::text")
    ) {
      const [orgId, userId, eventType, deliveryMode, endpointKey] = values as [
        string, string, string, string, string,
      ];
      const found = [...state.subscriptions.values()].find((entry) =>
        entry.orgId === orgId && entry.userId === userId && entry.eventType === eventType &&
        entry.deliveryMode === deliveryMode && (entry.webhookUrl ?? "") === endpointKey);
      return found
        ? { rows: [{ subscription_id: found.subscriptionId, active: found.active }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (
      sql.includes("FROM public.event_subscriptions") &&
      sql.includes("FOR UPDATE") &&
      sql.includes("active = true") &&
      !sql.includes("endpoint_key = $5")
    ) {
      const [orgId, userId] = values as [string, string];
      const rows = [...state.subscriptions.values()]
        .filter((entry) => entry.orgId === orgId && entry.userId === userId && entry.active)
        .map((entry) => ({ subscription_id: entry.subscriptionId }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("INSERT INTO public.event_subscriptions")) {
      const [orgId, subscriptionId, userId, eventType, deliveryMode, webhookUrl, webhookSecret, lastAcked] = values as [
        string, string, string, string, string, string | null, string | null, string | null,
      ];
      seedSubscription(state, {
        subscriptionId,
        orgId,
        userId,
        eventType,
        deliveryMode,
        webhookUrl,
        webhookSecret,
        lastAckedEventId: lastAcked,
      });
      return { rows: [{ subscription_id: subscriptionId, webhook_secret: webhookSecret }], rowCount: 1 };
    }

    if (sql.includes("UPDATE public.event_subscriptions") && sql.includes("SET active = true")) {
      const [orgId, subscriptionId, cursor] = values as [string, string, string | null];
      const found = state.subscriptions.get(subscriptionId);
      if (!found || found.orgId !== orgId) return { rows: [], rowCount: 0 };
      found.active = true;
      found.lastAckedEventId = cursor ?? found.lastAckedEventId;
      found.updatedAt = "2026-12-20T00:04:00.000Z";
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE public.event_subscriptions") && sql.includes("SET active = false")) {
      // removeEventSubscription scopes by user; deactivateEventSubscription does not.
      if (sql.includes("user_id = $2")) {
        const [orgId, userId, subscriptionId] = values as [string, string, string];
        const found = state.subscriptions.get(subscriptionId);
        if (!found || found.orgId !== orgId || found.userId !== userId || !found.active) {
          return { rows: [], rowCount: 0 };
        }
        found.active = false;
        found.updatedAt = "2026-12-20T00:05:00.000Z";
        return sql.includes("RETURNING")
          ? { rows: [{ subscription_id: subscriptionId }], rowCount: 1 }
          : { rows: [], rowCount: 1 };
      }

      const [orgId, subscriptionId] = values as [string, string];
      const found = state.subscriptions.get(subscriptionId);
      if (!found || found.orgId !== orgId) return { rows: [], rowCount: 0 };
      found.active = false;
      found.updatedAt = "2026-12-20T00:05:00.000Z";
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("FROM public.event_subscriptions") && sql.includes("active, created_at")) {
      const [orgId, userId] = values as [string, string];
      const rows = [...state.subscriptions.values()]
        .filter((entry) => entry.orgId === orgId && entry.userId === userId)
        .sort((left, right) => (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : left.subscriptionId < right.subscriptionId ? -1 : 1))
        .map((entry) => ({
          subscription_id: entry.subscriptionId,
          event_type: entry.eventType,
          delivery_mode: entry.deliveryMode,
          webhook_url: entry.webhookUrl,
          active: entry.active,
          created_at: entry.createdAt,
          last_acked_event_id: entry.lastAckedEventId,
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("FROM public.event_subscriptions") && sql.includes("webhook_secret")) {
      const [orgId, eventTypes] = values as [string, string[]];
      const rows = [...state.subscriptions.values()]
        .filter((entry) => entry.orgId === orgId && entry.active && eventTypes.includes(entry.eventType))
        .map((entry) => ({
          subscription_id: entry.subscriptionId,
          user_id: entry.userId,
          event_type: entry.eventType,
          delivery_mode: entry.deliveryMode,
          webhook_url: entry.webhookUrl,
          webhook_secret: entry.webhookSecret,
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("INSERT INTO public.event_deliveries")) {
      const [orgId, eventId, subscriptionId, status, lastError] = values as [
        string, string, string, string, string | null,
      ];
      const key = deliveryKey(orgId, subscriptionId, eventId);
      // The unique key is what turns at-least-once queue delivery into
      // exactly-once delivery for a subscriber.
      if (state.deliveries.has(key)) return { rows: [], rowCount: 0 };
      state.deliveries.set(key, { orgId, subscriptionId, eventId, status, lastError });
      return { rows: [{ subscription_id: subscriptionId }], rowCount: 1 };
    }

    if (sql.includes("FROM public.event_deliveries")) {
      const [orgId, subscriptionIds, eventIds] = values as [string, string[], string[]];
      const rows = [...state.deliveries.values()]
        .filter((entry) => entry.orgId === orgId && subscriptionIds.includes(entry.subscriptionId) && eventIds.includes(entry.eventId))
        .map((entry) => ({ subscription_id: entry.subscriptionId, event_id: entry.eventId }));
      return { rows, rowCount: rows.length };
    }

    throw new Error(`Fake event database does not handle this query: ${sql}`);
  }

  return { query, client: { query } as unknown as Client, state, queries };
}
