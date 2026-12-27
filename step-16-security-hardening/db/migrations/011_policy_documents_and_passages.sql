-- Step 08: search by meaning on Neon.
--
-- pgvector is installed per database, and every row carries its company in the
-- key under the same forced row-level security as the sales tables (step 6).
-- The company and the vector stay on the same row: an approximate index filters
-- after it scans, so a separate embeddings table would silently return too few
-- rows for a company.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE public.policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL
    CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title text NOT NULL
    CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  -- Null when a document was added through the MCP tool rather than a file.
  source_file text,
  -- The whole document, so an admin update can re-split it into rules.
  content text NOT NULL
    CHECK (length(content) BETWEEN 1 AND 20000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE public.policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  -- The physical 1-based line in the source document, so "Returns, line 4"
  -- can be checked in the file itself.
  line integer NOT NULL CHECK (line > 0),
  content text NOT NULL
    CHECK (length(content) BETWEEN 1 AND 4000),
  -- bge-m3 makes 1,024 numbers; a different model needs a new column, not a
  -- mixed table, because vectors from two models cannot be compared.
  embedding vector(1024) NOT NULL,
  embedding_model text NOT NULL
    CHECK (length(embedding_model) BETWEEN 1 AND 100),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- Products gain one plain sentence and the vector for it. The model name is
-- kept beside the vector so a search can never compare numbers from two models.
ALTER TABLE public.products
  ADD COLUMN description text,
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_embedding_model text,
  ADD CONSTRAINT products_description_not_blank
    CHECK (description IS NULL OR length(btrim(description)) > 0);

-- One sentence per sample SKU. The migration runner applies this inside
-- demo-stockroom's tenant transaction, so it updates the sample catalog only;
-- companies seeded later get their descriptions from scripts/seed-company.ts.
UPDATE public.products
   SET description = CASE product_sku
     WHEN 'P-101' THEN 'General-purpose packing tape for sealing cartons and wrapping pallets.'
     WHEN 'P-102' THEN 'Adhesive shipping labels for addressing parcels and boxes.'
     WHEN 'P-103' THEN 'Bubble wrap for cushioning fragile items in transit.'
     WHEN 'P-201' THEN 'Desktop organizer with compartments for pens, clips and small office supplies.'
     WHEN 'P-202' THEN 'Stackable cardboard file box for storing and archiving paper documents.'
     WHEN 'P-203' THEN 'Set of lined notebooks for meeting notes and daily planning.'
     WHEN 'P-301' THEN 'Reusable stainless-steel water bottle for everyday hydration.'
     WHEN 'P-302' THEN 'Reusable cotton tote bag for carrying groceries and shopping.'
     WHEN 'P-303' THEN 'Set of glass jars with lids for storing dry goods and leftovers.'
     ELSE description
   END
 WHERE description IS NULL;

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector is NOBYPASSRLS and reads and writes only through a tenant
-- transaction. DELETE is needed to replace a document's passages in one go.
REVOKE ALL PRIVILEGES ON public.policy_documents, public.policy_passages
  FROM PUBLIC, stockroom_step_08_connector;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.policy_documents, public.policy_passages
  TO stockroom_step_08_connector;
