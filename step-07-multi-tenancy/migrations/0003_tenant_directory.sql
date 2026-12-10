CREATE TABLE tenant_directory (
  organizationId TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  databaseBindingName TEXT,
  CHECK (
    (tier = 'shared' AND databaseBindingName IS NULL)
    OR (tier = 'enterprise' AND databaseBindingName IS NOT NULL)
  )
);

INSERT INTO tenant_directory (organizationId, tier)
SELECT id, 'shared' FROM organization;
