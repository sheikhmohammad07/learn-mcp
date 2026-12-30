-- Step 16 (Security hardening): append-only audit log for MCP tool/task calls.
-- Stores who did what and the outcome. Never stores secrets, request arguments,
-- raw tool results, or full personal data.

CREATE TABLE public.tool_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  user_id text NOT NULL,
  request_id text NOT NULL,
  tool_name text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('ok', 'error', 'input_required', 'rate_limited')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX tool_audit_events_org_created_at_idx
  ON public.tool_audit_events (org_id, created_at DESC);

ALTER TABLE public.tool_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_audit_events FORCE ROW LEVEL SECURITY;

CREATE POLICY tool_audit_events_tenant_isolation
  ON public.tool_audit_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON TABLE public.tool_audit_events TO stockroom_step_16_connector;
