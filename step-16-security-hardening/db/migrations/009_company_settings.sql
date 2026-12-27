CREATE TABLE public.company_settings (
  org_id text PRIMARY KEY,
  currency char(3) NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL DEFAULT 1
    CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (sales_threshold BETWEEN 0 AND 1000000000),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE ALL PRIVILEGES ON public.company_settings FROM PUBLIC, stockroom_step_07_connector;
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_step_07_connector;
