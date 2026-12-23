-- Step 13: durable sales report Workflows.
--
-- A sales report row records one Workflow run and its finished report. The
-- lines table is temporary staging for paged reads; it is cleared once the
-- summary is saved. Both tables carry org_id, use forced row-level security,
-- and are reachable by the connector only through a tenant transaction.

CREATE TABLE public.sales_reports (
  org_id text NOT NULL,
  report_id uuid NOT NULL,
  requested_by text NOT NULL,
  year integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step text NOT NULL
    CHECK (length(btrim(current_step)) BETWEEN 1 AND 200),
  summary jsonb
    CHECK (summary IS NULL OR jsonb_typeof(summary) = 'object'),
  monthly_totals jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(monthly_totals) = 'array'),
  product_totals jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(product_totals) = 'array'),
  customer_totals jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(customer_totals) = 'array'),
  approved_by text,
  approved_at timestamptz,
  published_at timestamptz,
  refusal_reason text
    CHECK (refusal_reason IS NULL OR length(btrim(refusal_reason)) BETWEEN 1 AND 500),
  failure_reason text
    CHECK (failure_reason IS NULL OR length(btrim(failure_reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  CHECK (status NOT IN ('refused', 'expired') OR refusal_reason IS NOT NULL),
  CHECK (status <> 'failed' OR failure_reason IS NOT NULL),
  CHECK (
    status <> 'published'
    OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND published_at IS NOT NULL)
  )
);

CREATE TABLE public.sales_report_lines (
  org_id text NOT NULL,
  report_id uuid NOT NULL,
  page_number integer NOT NULL CHECK (page_number > 0),
  order_id integer NOT NULL,
  line_number integer NOT NULL CHECK (line_number > 0),
  order_date date NOT NULL,
  customer_id bigint NOT NULL,
  customer_name text NOT NULL,
  product_id bigint NOT NULL,
  product_sku text NOT NULL,
  product_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, report_id, page_number, order_id, line_number),
  FOREIGN KEY (org_id, report_id)
    REFERENCES public.sales_reports (org_id, report_id) ON DELETE CASCADE
);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.sales_report_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_report_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_report_lines
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE ALL PRIVILEGES ON public.sales_reports, public.sales_report_lines
  FROM PUBLIC, stockroom_step_13_connector;
GRANT SELECT, INSERT, UPDATE ON public.sales_reports TO stockroom_step_13_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sales_report_lines TO stockroom_step_13_connector;
