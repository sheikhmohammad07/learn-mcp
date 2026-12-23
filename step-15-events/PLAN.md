# Step 15 plan: MCP Events

## MCP Events extension (docs summary)

Source docs (step-linked):
- https://modelcontextprotocol.io/extensions/events/overview
- https://modelcontextprotocol.io/extensions/client-matrix

Events add server-initiated domain notifications to MCP (different from core `list_changed` notifications). A client opts in, discovers event types, subscribes, receives occurrences, and resumes with a cursor after disconnects. Support is negotiated per request: the server advertises `io.modelcontextprotocol/events` in `server/discover` capabilities, and the client declares the same extension in per-request `_meta.io.modelcontextprotocol/clientCapabilities.extensions`.

### How clients subscribe

1. **Capability negotiation.** Server advertises `io.modelcontextprotocol/events` (and `listChanged` if it emits `notifications/events/list_changed`). Client declares the extension in per-request capabilities.
2. **Discovery (`events/list`).** Client calls `events/list`. Each event type declares `name`, `inputSchema` (subscription arguments), `payloadSchema` (delivered data), and supported `delivery` modes.
3. **Subscribe.** Client subscribes with an event name + arguments using one delivery mode the event type supports. `cursor: null` means "start from now". The client owns its subscription list (there is no server list-subscriptions method) and can rebuild server-side state.
4. **Receive occurrences.** Each delivered occurrence is `{eventId, name, timestamp, data, cursor}`. The client stores the cursor after each delivery and dedupes by `eventId`.
5. **Resume.** After disconnect/restart the client resubscribes with its stored cursor. If the server cannot serve from that position it returns `truncated: true` (possible gap); `cursor: null` for a type means no replay/history. `maxAgeMs` can bound replay.

### How servers emit (poll, push, webhook)

An event type advertises any non-empty subset of modes; the client picks one it can use (SDKs typically prefer webhook, then push, then poll).

- **Poll (`events/poll`).** Client asks for new events at the server-recommended interval (`nextPollMs`). Server holds no per-client connection state. Response carries events, cursor, nextPollMs. Best fit for stateless/serverless Workers.
- **Push (`events/stream`).** Client holds a long-lived request open; server delivers events on it as notifications. Good for connected/local clients; awkward as the primary mode for a stateless Worker connection model.
- **Webhook (`events/subscribe`).** Client registers an `https` callback URL; server POSTs signed event deliveries to it under a renewable TTL. Good for remote clients that cannot hold a connection. Server must verify the endpoint before delivery, validate destination IPs to prevent SSRF, and sign deliveries (Standard Webhooks HMAC). Webhook ordering is best-effort; poll/push are ordered within a subscription.

### Guarantees / security constraints

- Delivery is at-least-once when upstream is durable and the client resumes from the last cursor; `eventId` is stable for dedupe.
- Payloads are untrusted data (treat like tool results). Keep payloads minimal (IDs + small facts), never full records or personal data.
- Check authorization at subscribe time, re-check at delivery time, and stop delivery / remove subscription when access is revoked. Receiving an event never authorizes follow-up actions.
- Webhook URLs: `https` only, verify endpoint, validate destination IPs (no private/local/link-local/redirect-to-internal), do not follow redirects.

### Current client support (check before testing)

Events is Beta (SEP-3415 Final, spec 2026-07-28+). The live client matrix shows support is rolling out and uneven by mode (for example Claude Code advertises poll/push, ChatGPT advertises webhook; Claude web/desktop do not currently show Events support). Because support is not universal, keep a plain `list_recent_events` fallback tool.

## This server (step 15) — current shape

- Stateless MCP server on a Cloudflare Worker (`createMcpHandler`), `/mcp`, Better Auth + tenant resolved per request (`resolveTenantContext` -> `TenantContext {orgId,userId,role,tier,...}`).
- Business data in Neon behind `withTenantDatabase` (tenant transaction + RLS). Per-user state in `UserState` Durable Object named `org:<orgId>:user:<userId>`.
- Background work uses Cloudflare Queues (`ORDER_IMPORTS_QUEUE` + DLQ) with tenant envelope and live role re-check at consume time. Durable report work uses Workflows/Tasks.
- Order creation paths to hook: `create_order` tool and `submit_draft` (both call `createOrder()` inside a tenant tx). Bulk import inserts rows directly (`applyImportBatch`) and should also emit order-created events.
- Company settings already include `salesThreshold` (`company_settings`, KV-cached). No event code exists yet.

## Event support plan

### 1. Event names and payloads (small, actionable, IDs not PII)

Define in `src/events.ts` (Zod schemas + TS types + builders). Common stored/delivered envelope:

```ts
type BusinessEvent = {
  eventId: string;          // uuid, stable (dedupe key for consumers)
  eventType: "order.created" | "sales.threshold_reached";
  occurredAt: string;       // ISO timestamp
  orgId: string;            // tenant; never accepted from input
  source: "create_order" | "submit_draft" | "bulk_import";
  actorUserId: string;      // verified user who caused it (audit)
  dedupeKey: string;        // idempotent emission key
  payload: OrderCreatedPayload | SalesThresholdReachedPayload;
  schemaVersion: 1;
};
```

- **`order.created`** (emitted when an order is committed)
  - Payload: `{ orderId, orderDate, lineCount, total, currency, customer: { id, name } }`
  - `customer.name` is a display name only; no email, phone, address, payment data, no full order rows. A client needing more calls existing read tools (`list_orders` / `get_sales_summary`) scoped to the same company.
  - Dedupe key: `order.created:<orderId>`.
- **`sales.threshold_reached`** (emitted when a month's sales cross the configured threshold)
  - Payload: `{ month: "YYYY-MM", totalSales, threshold, currency, triggerOrderId }`
  - No customer PII. Dedupe key: `sales.threshold_reached:<orgId-scope-implicit>:<month>:<threshold>` (stored as a unique business key per org) so the same month/threshold emits once.
  - Trigger rule: after an order commits, compute current month total for the company (tenant tx) and compare to `company_settings.salesThreshold`. Emit only on the transition to crossed (first time for that month+threshold), never on every later order.

### 2. Subscriptions and threshold state (where they live, and tradeoff)

**Per-user subscriptions (authoritative user view): `UserState` Durable Object** (`src/user-state.ts`), keyed by verified `tenantObjectName(tenant)` (`org:<orgId>:user:<userId>`). Add atomic methods (no network I/O inside DO):
- `listEventSubscriptions()`
- `upsertEventSubscription({ eventType, deliveryMode, webhookUrl?, cursor? })` (validates input)
- `removeEventSubscription(subscriptionId)`
- `ackEventCursor(subscriptionId, cursor/eventId)`

Stored per user: active subscriptions, delivery mode, webhook URL (webhook mode), last acked cursor/eventId, createdAt. This keeps per-user state consistent and private.

**Company fanout index (for delivery): Neon table `event_subscriptions`** (RLS, `org_id` scoped). Columns: `subscription_id`, `org_id`, `user_id`, `event_type`, `delivery_mode`, `webhook_url`, `webhook_secret` (generated once, shown once at subscribe; used for HMAC signing), `active`, `last_acked_event_id`, `created_at`, `updated_at`. Unique on `(org_id, user_id, event_type, delivery_mode, coalesce(webhook_url,''))`.

**Tradeoff (also record in NOTES.md):** per-user DO is simple and atomic for one user's subscription/cursor state, but a company-wide event (`sales.threshold_reached`) must reach every subscribed user and DO instances cannot be enumerated. A single company EventHub DO (`org:<orgId>`) would centralize fanout/state, but would hold every member's subscriptions and become a hot multi-user object. The chosen hybrid keeps user ownership/cursor in the UserState DO and uses a tenant-RLS Neon subscription index for fanout/listing delivery targets; both are scoped by verified org/user. (For poll-only fallback the DO alone is enough; the index is required for webhook fanout.)

**Threshold state (once-only):** Neon `event_threshold_marks` (RLS) with unique `(org_id, event_type, period_month, threshold_value)`. The row is inserted in the same tenant transaction that detects the crossing; the unique constraint makes duplicate emissions harmless. The outbox row also uses a deterministic dedupe key. This is atomic with the order commit and safe across retries/concurrent workers (DO state would not be atomic with the Neon order tx).

### 3. Outbox + delivery tables (Neon, RLS, migration `025_events.sql`)

Add `db/migrations/025_events.sql` (after 024). All tables include `org_id text not null`, RLS forced/enabled, policies `USING/WITH CHECK (org_id = current_setting('app.tenant_id', true))`, grants to connector role.

- `business_events` (durable outbox / event log)
  - `event_id uuid primary key`, `org_id`, `event_type`, `dedupe_key`, `occurred_at timestamptz`, `actor_user_id`, `source`, `payload jsonb`, `published_at timestamptz null`, `publish_attempts int default 0`, `last_error text null`
  - unique `(org_id, event_type, dedupe_key)`
  - index `(org_id, occurred_at desc, event_id desc)` for recent-events query
- `event_subscriptions` (fanout index; see above)
- `event_deliveries` (dedupe per subscription)
  - `org_id`, `event_id`, `subscription_id`, `status` (`delivered`/`failed`), `delivered_at`, `attempt_count`, `last_error`
  - unique `(org_id, subscription_id, event_id)` so redelivery is a no-op
- `event_threshold_marks` (once-per-month/threshold)
  - `org_id`, `event_type`, `period_month date`, `threshold_value numeric`, `event_id uuid`, `created_at`
  - unique `(org_id, event_type, period_month, threshold_value)`

### 4. How events are emitted and delivered through a queue

**Write path (transactional outbox; never announce uncommitted work):**
1. Tool handler (`create_order` / `submit_draft` / import batch) runs inside `withTenantDatabase` transaction.
2. `createOrder()` inserts order + items, reads customer name, computes month total for the order month, reads company settings threshold. It inserts `business_events` row(s) in the same transaction:
   - always `order.created` (`dedupe_key order.created:<orderId>`).
   - `sales.threshold_reached` only when threshold > 0, month total >= threshold, and inserting `event_threshold_marks` for that month+threshold succeeds (first cross).
3. Transaction commits. Only after commit, handler enqueues a publish message to `EVENTS_QUEUE` (`learn-mcp-step-15-events`) with `{ tenant: envelope, eventIds }`. The tool returns immediately (no waiting on subscribers/webhooks).
4. If queue send fails after commit, the outbox rows remain unpublished (`published_at null`) and are discoverable by `list_recent_events`/a reconciliation path; log error but do not fake delivery.

**Queue consumer (`src/event-queue.ts`, new):**
- Message schema: `{ tenant: {orgId,userId,requestId}, eventIds: uuid[] }` (validated with Zod). Per-message ack/retry like the import queue.
- For each message: resolve tenant route from D1 (`resolveTenantRoute`); load events by id in `withTenantDatabase` for that org; load active subscriptions for those event types in the same tenant tx.
- **Delivery rules:**
  - **Poll:** no outbound push. Event is durably available via `list_recent_events` (and Events poll endpoint when implemented). Mark publishable.
  - **Push (`events/stream`):** only for live connected sessions that declared Events capability; for this stateless Worker, push is best-effort/not primary. Record as pending/poll-available unless an active transport binding exists.
  - **Webhook (`events/subscribe`):** before each delivery re-check subscriber is still a current member (`lookupMemberRole`); if removed, deactivate subscription and skip. Validate webhook URL at subscribe time and at send time: `https:` only, reject localhost/private/link-local/multicast/reserved IP literals and hosts resolving to them, no credentials in URL, `redirect: "manual"` (do not follow redirects). POST JSON body `{eventId,name:eventType,timestamp,tenant:{orgId},data:payload,cursor}` with Standard Webhooks-style HMAC signature headers using the subscription secret; timeout (e.g. 5s). On 2xx record delivery row; on non-2xx/timeout throw to retry (queue retry/DLQ).
- After each subscription/event attempt, insert `event_deliveries` (unique) to dedupe. Mark `business_events.published_at` when the publish pass completes (or when only poll subscribers exist). DLQ marks publish failure reason; never drops the outbox record.

**Queue config:** add `EVENTS_QUEUE`/`EVENTS_DLQ` bindings and triggers in `cloudflare.config.ts` (separate from import queue), plus handler dispatch in `src/index.ts` `queue()` by `batch.queue`.

### 5. Duplicates and safety

- **Stable IDs:** `eventId` is a UUID generated once and stored in outbox; same id is reused on every delivery/retry.
- **Outbox dedupe:** unique `(org_id,event_type,dedupe_key)` prevents double-insert for the same business fact (order created once, threshold month crossed once).
- **Delivery dedupe:** unique `(org_id,subscription_id,event_id)` in `event_deliveries`; consumer checks/insert-on-conflict before sending.
- **Threshold once-only:** `event_threshold_marks` unique key + same-tx check.
- **Retry safety:** queue redelivery repeats the same message/event IDs; consumer is idempotent. Import/order creation remains idempotent as before.
- **Tenant isolation:** every event row carries `org_id`; RLS enforced in tx; tenant envelope required on queue messages; route resolved from D1; webhook delivery re-checks current membership. No cross-company listing/delivery.
- **Payload safety:** minimal fields, no PII beyond customer display name/id, no secrets, no full records. Webhook SSRF guard + signed body.

### 6. Fallback tool for clients without Events

Add `list_recent_events` (read-only tool, available regardless of Events extension support):
- Input: `{ eventTypes?: ("order.created"|"sales.threshold_reached")[], limit?: 1..50 (default 20), cursor?: string }`.
- Reads `business_events` for the signed-in company via `withTenantDatabase` (RLS). Ordered newest-first (or cursor-based). Returns `{ events: [{eventId,eventType,occurredAt,payload}], nextCursor, message }`.
- Cursor is an opaque encoded value containing timestamp+eventId (validated against the tenant-scoped result) so it cannot be used across companies.
- Also expose `list_event_subscriptions` (read), `subscribe_to_events` (write), `unsubscribe_from_events` (write) for explicit subscription management; for poll clients, subscription records intent/cursor and `list_recent_events` is the delivery surface.

### 7. MCP Events protocol surface (as support allows)

- Advertise `io.modelcontextprotocol/events` capability when the SDK/server supports extension negotiation; register `events/list` (event type definitions + delivery modes), and handlers for poll/webhook/push modes supported by the runtime.
- Because support is rolling out and this server is stateless on Workers, implement poll + webhook subscription records and the `list_recent_events` fallback first; gate push on actual transport capability. Document actual support status in `NOTES.md` with the client matrix.

### 8. Event-driven example flow

Example (documented in NOTES/code comment): when `sales.threshold_reached` arrives (or is seen via `list_recent_events`), the model can call `generate_sales_report` for that month and show the `task-status` widget; when `order.created` arrives, it can refresh `list_orders` / sales chart. Events carry IDs/facts only; the model uses normal tools for full data.

### 9. Files to change/add

- Add: `src/events.ts`, `src/event-queue.ts`, `db/migrations/025_events.sql`, `test/events.test.ts` (and isolation assertions).
- Change: `src/sales.ts` (return customer name; insert outbox rows; threshold check), `src/index.ts` (register event tools, enqueue after commit, queue dispatch for events queue), `src/imports.ts` / `src/import-queue.ts` as needed for imported-order events, `src/user-state.ts` (subscription/cursor methods), `src/tool-input-schemas.ts`, `cloudflare.config.ts` (EVENTS_QUEUE + DLQ bindings/triggers), `src/env.d.ts` / worker types.
- Keep README untouched. No secrets.

### 10. Tests / verification

- Outbox row written in same tx as order; rolled-back tx emits nothing.
- Duplicate delivery ignored (`event_deliveries` unique / dedupe key).
- Threshold emits once per org+month+threshold (second crossing order does not emit).
- Cross-tenant isolation: company A cannot see company B events/subscriptions; delivery refuses removed member.
- `list_recent_events` fallback returns tenant-only events and cursor pagination.
- Manual: deploy, create order -> `order.created`; lower threshold then cross it -> `sales.threshold_reached`; poll `list_recent_events`; confirm duplicate webhook/delivery ignored.

## Manual actions (I cannot do / must be done by you)

- Create real step-15 Cloudflare resources (D1/KV/Hyperdrive, `learn-mcp-step-15-order-imports` queue+DLQ, new `learn-mcp-step-15-events` queue+DLQ) and paste real IDs into `cloudflare.config.ts`.
- Create Neon `step-15` branch from step-14 and apply migrations (including `025_events.sql`) to shared + enterprise tenant DBs with owner credentials from git-ignored `.migration.vars`; set connector role password via migration flow.
- Run secret-setting commands in your own terminal (`cf workers secrets update BETTER_AUTH_SECRET` / `BETTER_AUTH_URL`) and run Hyperdrive create commands that contain passwords locally.
- Deploy only when ready (`npm run deploy`), then test in Claude/ChatGPT and record client support status + screenshots/NOTES.
