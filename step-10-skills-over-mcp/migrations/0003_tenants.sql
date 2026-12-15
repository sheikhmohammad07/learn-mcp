CREATE TABLE tenants (
  org_id TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  database_binding_name TEXT,
  CHECK (
    (tier = 'shared' AND database_binding_name IS NULL)
    OR (tier = 'enterprise' AND database_binding_name IS NOT NULL)
  )
);

INSERT INTO tenants (org_id, tier)
SELECT id, 'shared' FROM organization;
