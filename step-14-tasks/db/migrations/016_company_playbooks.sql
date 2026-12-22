CREATE TABLE public.company_playbooks (
  org_id text PRIMARY KEY,
  monthly_sales_target numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (monthly_sales_target BETWEEN 0 AND 1000000000),
  product_terms text NOT NULL DEFAULT ''
    CHECK (char_length(product_terms) <= 4000),
  sign_off_steps text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(sign_off_steps) <= 10),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE ALL PRIVILEGES ON public.company_playbooks FROM PUBLIC, stockroom_step_10_connector;
GRANT SELECT, INSERT, UPDATE ON public.company_playbooks TO stockroom_step_10_connector;
