# Step 15 — MCP Events (notes)

## Events

- `order.created` is emitted whenever an order is committed (`create_order`, `submit_draft`, or a bulk-import row). Payload: `orderId`, `orderDate`, `lineCount`, `total`, `currency`, `customer { id, name }` (small facts/IDs only; no line items or personal data beyond the display name).
- `sales.threshold_reached` is emitted when a month's sales total first crosses the company's configurable `salesThreshold` (from `company_settings`). Payload: `month`, `totalSales`, `threshold`, `currency`, `triggerOrderId`.

Both payloads are documented in `src/events.ts`.

## Transactional outbox (why the order and the event agree)

`recordOrderCreated` runs inside the same tenant transaction as the order insert (`create_order` / `submit_draft` / each bulk-import row). It writes:

1. a `business_events` outbox row (`order.created`, deduped by `org_id + event_type + dedupe_key` = `order.created:<orderId>`), and
2. when the month total reaches the threshold, an `event_threshold_marks` row (primary key = company + type + month + threshold) and a `sales.threshold_reached` outbox row.

Because the outbox write is in the same transaction as the business change, a rolled-back order never produces an event, and a committed order always has its outbox row. Publishing happens only after commit (`enqueueBusinessEvents` is called after `withTenantDatabase` returns). The queue send is best-effort: if it fails after commit, the event stays in the outbox (`published_at` null) and is still readable via `list_recent_events` — so a failed send never loses an event, and a slow client never blocks the tool call (the tool returns before delivery).

## Publishing / delivery

- Outbox rows are published through a Cloudflare Queue (`EVENTS_QUEUE`, with its own DLQ), like the step-12 import queue. The queue handler (`src/event-queue.ts`) loads the outbox rows and active subscriptions for the tenant, delivers webhooks, records per-subscription deliveries, then marks events published.
- Each queue message carries the step-7 tenant envelope (`orgId`, `userId`, `requestId`) and the event IDs. The handler resolves the tenant route from D1 (never trusts the message), scopes every DB query by `org_id` (RLS), and only delivers to subscriptions in the same company.
- Delivery is idempotent: `event_deliveries` has a unique key `(org_id, subscription_id, event_id)`, so a redelivered queue message does not send twice. A delivery row is written only for a completed (or permanently invalid-endpoint) delivery, never for a transient failure the queue will retry.
- Before delivering to a webhook subscription the handler re-checks the subscriber's current membership/role in D1; a removed/demoted user is not delivered to and the subscription is deactivated. Endpoint safety is checked at subscribe time and again at send time: `https://` only, no credentials, no localhost/`.local`/`.internal`, no private/loopback/link-local/multicast/CGNAT/reserved IP literals (IPv4/IPv6, including mapped IPv4), and `redirect: "manual"` so a public host cannot bounce delivery to an internal address. (Workers can't DNS-resolve names here, so name-based SSRF is limited by the no-redirect + https + host rules rather than a platform guarantee.)

## Where subscriptions and threshold state live (trade-off)

**Threshold state — `event_threshold_marks` table (Neon, in the order transaction).** The "has this month already crossed this threshold?" decision must be atomic with the order that crosses it, otherwise two concurrent orders could both emit `sales.threshold_reached`. A DB row with primary key `(org_id, event_type, period_month, threshold_value)`, inserted in the same transaction, gives an atomic once-only mark (a second insert does nothing). This lives in the database, not in a Durable Object, because it has to commit/roll back with the order.

**Subscriptions — hybrid: per-user Durable Object + company fanout index table.** The two options considered:

- *Per user in their `UserState` Durable Object (step 11):* simple and private — each user's subscription/cursor lives with their own state and is atomic for that user. But a company-wide event like `sales.threshold_reached` must then find every subscribed user, and Durable Object instances cannot be listed/enumerated, so there is no way to fan out from "an event happened" to "which users subscribed".
- *One Durable Object per company (named from the company ID):* one place to enumerate and fan out to every member's subscription, and easy to answer "who in this company wants this event?". But it becomes a single hot object shared by every member of the company (all subscription reads/writes/acks serialize through it), and it holds every member's subscription state.

**Decision (implemented):** split the two concerns. The per-user `UserState` Durable Object keeps the user's own subscription copy and last-acked cursor (private, atomic per user, matches the step-11 model). The `event_subscriptions` table in Neon is the company-wide fanout index the queue worker can enumerate (`WHERE org_id = $1 AND active = true AND event_type = ANY(...)`), because SQL can list rows but DOs cannot be listed. The worker re-checks membership at delivery time, so the table is an index, not an authority grant. `list_recent_events` remains the fallback delivery surface for clients without push/webhook delivery.

## How an event leads the model to act (example flow)

Events are small facts, not commands. The server records them; the model (or a webhook receiver) decides what to do next by calling normal, tenant-scoped tools.

**Example: `sales.threshold_reached` -> start a report task and show its widget**

1. A user creates an order (`create_order` / `submit_draft` / bulk import). The order and an `order.created` outbox row commit in the same transaction. If that order pushes the month's total over `company_settings.salesThreshold`, the same transaction also records a one-time `sales.threshold_reached` event (month, total, threshold, currency, triggerOrderId).
2. After commit, the server queues the event IDs. The events queue publishes to active subscribers (or a client catches up later with `list_recent_events`).
3. The model reads the event (push/webhook delivery, or by polling `list_recent_events`) and sees `sales.threshold_reached` for 2026-12 with total 12,500.00 over the 10,000.00 USD threshold.
4. The model reacts by starting durable work: it calls `generate_sales_report` for the relevant period. The tool returns a task/run handle immediately and renders the `task-status` widget (`ui://stockroom/task-status.html`) so the user can watch progress.
5. The model follows up with `tasks/get` / `get_report_status` and, when an admin is ready, `approve_report` — each step is a normal tool call, re-checked against current membership/role.

**Example: `order.created` -> show context in a widget**

1. `list_recent_events` returns a new `order.created` (orderId, customer, total).
2. The model calls `list_orders` (filtered) or opens the `orders-table` / `sales-chart` widget to show the updated picture; it does not trust the event payload as the full record, it uses the ID to fetch the scoped data.

In both cases the event carries only IDs/small facts, the follow-up action is an explicit tool call, and every read/write stays inside the same authenticated company.

## How to trigger and confirm each event (deployed server)

Prereq: deployed `/mcp` URL connected in the client, signed in to a company, and the company has at least one customer and one product (and migrations applied, including `025_events.sql`).

1. **`order.created`**
   - Trigger: call `create_order` with a real `customerId`/`items` (or build a draft and `submit_draft`).
   - Confirm: call `list_recent_events` (or `list_recent_events` with `eventTypes: ["order.created"]`). The new event shows `eventType: "order.created"` with `orderId`, `total`, `customer`, etc.

2. **`sales.threshold_reached`**
   - Trigger: set a low threshold so the next order crosses it, e.g. `update_company_settings` with `salesThreshold: 0.01` (keep currency/fiscal month). Then create an order in that month (`create_order`). The threshold event emits once per company + month + threshold value.
   - Confirm: call `list_recent_events` with `eventTypes: ["sales.threshold_reached"]`. You should see one event with `month`, `totalSales`, `threshold`, `triggerOrderId`. Creating another order in the same month/threshold should NOT add a second `sales.threshold_reached` (dedupe mark).

3. **Duplicate delivery is ignored**
   - Subscribe a webhook (`subscribe_to_events`, `deliveryMode: "webhook"`, an https endpoint you control). Trigger an order. The queue delivers and records a row in `event_deliveries`; a redelivered queue message finds that row and skips the POST (covered by `test/events.test.ts` “records a delivery once...”).

4. **Cross-company isolation**
   - With two companies, create an order in company A and call `list_recent_events` as company B — it returns none (covered by `test/events.test.ts` / tenancy tests; RLS scopes by `org_id`).
