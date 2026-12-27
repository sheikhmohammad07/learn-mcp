-- Step 15: MCP Tasks state for sales reports.
--
-- Extend the step 13 report row with its reporting period, the large-report
-- confirmation handshake, progress counters and cancellation. The row stays
-- the single source of truth for a task, and all access still goes through
-- the tenant transaction with forced row-level security.

ALTER TABLE public.sales_reports
  ADD COLUMN period_start date,
  ADD COLUMN period_end date,
  ADD COLUMN confirmation_required boolean NOT NULL DEFAULT false,
  ADD COLUMN input_request_id text
    CHECK (input_request_id IS NULL OR length(btrim(input_request_id)) BETWEEN 1 AND 200),
  ADD COLUMN input_request_expires_at timestamptz,
  ADD COLUMN confirmation_choice text
    CHECK (confirmation_choice IS NULL OR confirmation_choice IN ('accepted', 'declined')),
  ADD COLUMN confirmation_answered_by text,
  ADD COLUMN confirmation_answered_at timestamptz,
  ADD COLUMN estimated_order_count integer
    CHECK (estimated_order_count IS NULL OR estimated_order_count >= 0),
  ADD COLUMN pages_read integer NOT NULL DEFAULT 0
    CHECK (pages_read >= 0),
  ADD COLUMN orders_read integer NOT NULL DEFAULT 0
    CHECK (orders_read >= 0),
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancel_reason text
    CHECK (cancel_reason IS NULL OR length(btrim(cancel_reason)) BETWEEN 1 AND 500);

-- Rows created in step 13 cover one calendar year. Backfill their period
-- before the period columns become required.
UPDATE public.sales_reports
   SET period_start = make_date(year, 1, 1),
       period_end = make_date(year + 1, 1, 1)
 WHERE period_start IS NULL OR period_end IS NULL;

ALTER TABLE public.sales_reports
  ALTER COLUMN period_start SET NOT NULL,
  ALTER COLUMN period_end SET NOT NULL;

ALTER TABLE public.sales_reports
  DROP CONSTRAINT sales_reports_status_check;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check
    CHECK (status IN (
      'queued', 'running', 'awaiting_confirmation', 'awaiting_approval',
      'published', 'refused', 'expired', 'failed', 'cancelled'
    )),
  ADD CONSTRAINT sales_reports_period_order
    CHECK (period_end > period_start),
  ADD CONSTRAINT sales_reports_confirmation_exists
    CHECK (
      status <> 'awaiting_confirmation'
      OR (input_request_id IS NOT NULL AND input_request_expires_at IS NOT NULL)
    ),
  ADD CONSTRAINT sales_reports_cancellation_complete
    CHECK (status <> 'cancelled' OR (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL));

-- The connector role is renamed in 022 before this migration runs. Table-level
-- privileges from 021 already cover the new columns, so no new grant is needed.
