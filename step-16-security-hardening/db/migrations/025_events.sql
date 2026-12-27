-- Step 15: MCP Events — a transactional outbox, a company fanout index,
-- per-subscription delivery dedupe, and once-per-month threshold marks.
--
-- Events are written in the SAME tenant transaction as the business change
-- that caused them, so an order and its `order.created` event commit or roll
-- back together and uncommitted work is never announced. A queue worker
-- publishes them after the commit; a consumer that runs twice sends at most
-- once per subscription because of the event_deliveries key.
--
-- Every table carries org_id and uses the same forced row-level security as
-- the sales tables, so one company can never read another company's events,
-- subscriptions or deliveries.

-- The durable outbox and the event log. `dedupe_key` is the business fact
-- ("this order", "this month crossed this threshold"), so a retried write
-- cannot create a second row for the same fact.
CREATE TABLE public.business_events (
  org_id text NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL
    CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  dedupe_key text NOT NULL
    CHECK (length(btrim(dedupe_key)) BETWEEN 1 AND 300),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_user_id text NOT NULL,
  source text NOT NULL
    CHECK (source IN ('create_order', 'submit_draft', 'bulk_import')),
  -- Small facts and IDs only: no email, phone, address or payment data.
  payload jsonb NOT NULL,
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  published_at timestamptz,
  publish_attempts integer NOT NULL DEFAULT 0 CHECK (publish_attempts >= 0),
  last_error text
    CHECK (last_error IS NULL OR length(btrim(last_error)) BETWEEN 1 AND 500),
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, event_type, dedupe_key)
);

-- Newest-first page for the list_recent_events fallback tool.
CREATE INDEX business_events_recent_idx
  ON public.business_events (org_id, occurred_at DESC, event_id DESC);

-- The company-wide fanout index. The per-user Durable Object holds the same
-- subscription for the user's own view and cursor; this table is what a
-- delivery pass can actually enumerate, because Durable Objects cannot be
-- listed. The webhook secret is generated once, returned once at subscribe,
-- and used only to sign deliveries.
CREATE TABLE public.event_subscriptions (
  org_id text NOT NULL,
  subscription_id uuid NOT NULL,
  user_id text NOT NULL,
  event_type text NOT NULL
    CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  delivery_mode text NOT NULL CHECK (delivery_mode IN ('poll', 'push', 'webhook')),
  -- Only a webhook subscription carries an endpoint, and only over https.
  webhook_url text
    CHECK (webhook_url IS NULL OR (webhook_url ~ '^https://' AND length(webhook_url) <= 500)),
  webhook_secret text
    CHECK (webhook_secret IS NULL OR length(webhook_secret) BETWEEN 16 AND 200),
  -- Endpoint collapsed to '' for poll and push, so the unique key below also
  -- stops one user subscribing twice to the same type and mode.
  endpoint_key text GENERATED ALWAYS AS (coalesce(webhook_url, '')) STORED,
  active boolean NOT NULL DEFAULT true,
  last_acked_event_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, subscription_id),
  CHECK ((delivery_mode = 'webhook') = (webhook_url IS NOT NULL)),
  CHECK (webhook_secret IS NULL OR delivery_mode = 'webhook')
);

CREATE UNIQUE INDEX event_subscriptions_unique
  ON public.event_subscriptions (org_id, user_id, event_type, delivery_mode, endpoint_key);

-- One row per subscription and event. A redelivered queue message finds these
-- rows and skips the delivery it already made, which makes at-least-once
-- queue delivery look like exactly-once to the subscriber. A row is written
-- only for a completed delivery (or a permanently invalid endpoint), never
-- for a failed attempt that the queue will retry.
CREATE TABLE public.event_deliveries (
  org_id text NOT NULL,
  event_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('delivered', 'failed')),
  delivered_at timestamptz NOT NULL DEFAULT now(),
  attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  last_error text
    CHECK (last_error IS NULL OR length(btrim(last_error)) BETWEEN 1 AND 500),
  PRIMARY KEY (org_id, subscription_id, event_id),
  FOREIGN KEY (org_id, event_id)
    REFERENCES public.business_events (org_id, event_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, subscription_id)
    REFERENCES public.event_subscriptions (org_id, subscription_id) ON DELETE CASCADE
);

-- Why a month's sales crossed the threshold exactly once. The row is inserted
-- in the same transaction that detects the crossing, and the primary key makes
-- a concurrent or repeated detection insert nothing, so a second order in the
-- same month cannot emit a second event. `event_id` has no foreign key: the
-- mark is written a moment before its outbox row in the same transaction.
CREATE TABLE public.event_threshold_marks (
  org_id text NOT NULL,
  event_type text NOT NULL CHECK (event_type = 'sales.threshold_reached'),
  period_month date NOT NULL,
  threshold_value numeric NOT NULL CHECK (threshold_value > 0),
  event_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_type, period_month, threshold_value)
);

ALTER TABLE public.business_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.business_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.event_subscriptions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.event_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.event_deliveries
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.event_threshold_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_threshold_marks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.event_threshold_marks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector writes only through a tenant transaction and never deletes:
-- an outbox row is evidence of work that happened, not a cache.
REVOKE ALL PRIVILEGES ON public.business_events, public.event_subscriptions,
  public.event_deliveries, public.event_threshold_marks
  FROM PUBLIC, stockroom_step_16_connector;
GRANT SELECT, INSERT, UPDATE ON public.business_events TO stockroom_step_16_connector;
GRANT SELECT, INSERT, UPDATE ON public.event_subscriptions TO stockroom_step_16_connector;
GRANT SELECT, INSERT, UPDATE ON public.event_deliveries TO stockroom_step_16_connector;
GRANT SELECT, INSERT, UPDATE ON public.event_threshold_marks TO stockroom_step_16_connector;
