-- Step 12: background order imports with Cloudflare Queues.
--
-- An import records the user's request; each CSV row is recorded once with its
-- result, so a redelivered batch can never create a second order. Both tables
-- carry org_id and use the same forced row-level security as the sales tables.

CREATE TABLE public.imports (
  org_id text NOT NULL,
  import_id uuid NOT NULL,
  created_by text NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'refused')),
  total_rows integer NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  refusal_reason text
    CHECK (refusal_reason IS NULL OR length(btrim(refusal_reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK ((status = 'refused') = (refusal_reason IS NOT NULL))
);

CREATE TABLE public.import_rows (
  org_id text NOT NULL,
  import_id uuid NOT NULL,
  row_number integer NOT NULL CHECK (row_number > 0),
  status text NOT NULL CHECK (status IN ('done', 'failed')),
  order_id integer,
  reason text
    CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id),
  CHECK (
    (status = 'done' AND order_id IS NOT NULL AND reason IS NULL)
    OR (status = 'failed' AND order_id IS NULL AND reason IS NOT NULL)
  )
);

-- An imported order points back at its import row. The pair of columns is
-- either both null (orders created by tools or seeded) or both set.
ALTER TABLE public.orders
  ADD COLUMN import_id uuid,
  ADD COLUMN import_row_number integer,
  ADD CONSTRAINT orders_import_reference_complete
    CHECK ((import_id IS NULL) = (import_row_number IS NULL)),
  ADD CONSTRAINT orders_import_row_positive
    CHECK (import_row_number IS NULL OR import_row_number > 0),
  ADD CONSTRAINT orders_import_fk
    FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id);

-- One order per imported row, so a retried batch changes nothing.
CREATE UNIQUE INDEX orders_import_row_unique
  ON public.orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL;

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector writes only through a tenant transaction and never deletes.
REVOKE ALL PRIVILEGES ON public.imports, public.import_rows
  FROM PUBLIC, stockroom_step_12_connector;
GRANT SELECT, INSERT, UPDATE ON public.imports TO stockroom_step_12_connector;
GRANT SELECT, INSERT ON public.import_rows TO stockroom_step_12_connector;
