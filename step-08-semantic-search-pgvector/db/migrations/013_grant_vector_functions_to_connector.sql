-- Step 08: let the connector call pgvector's functions.
--
-- 007 revoked EXECUTE on every function in the schema and changed the schema's
-- default privileges to match, so a function created later is callable only by
-- its owner. 011 then installed pgvector, whose functions arrived with no right
-- for the connector. The `<=>` operator is a function call (cosine_distance
-- here), so every search failed with `permission denied for function
-- cosine_distance` even though the tables were readable.
--
-- The grant goes to the extension's own functions only, never to everything in
-- the schema, so a SECURITY DEFINER helper added later stays owner-only. It is
-- written as a loop rather than a list of names because a later pgvector
-- version may rename or add the functions a search needs; the extension's
-- dependency records say which those are.

DO $$
DECLARE
  connector_role text := 'stockroom_step_08_connector';
  vector_extension oid;
  vector_function record;
BEGIN
  SELECT oid INTO vector_extension FROM pg_catalog.pg_extension WHERE extname = 'vector';
  IF vector_extension IS NULL THEN
    RAISE EXCEPTION 'pgvector is not installed; run 011_policy_documents_and_passages.sql first.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = connector_role) THEN
    RAISE EXCEPTION 'The connector role % does not exist.', connector_role;
  END IF;

  -- `deptype = 'e'` marks the objects an extension owns.
  FOR vector_function IN
    SELECT n.nspname AS schema_name,
           p.proname AS function_name,
           pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments
      FROM pg_catalog.pg_depend AS d
      JOIN pg_catalog.pg_proc AS p ON p.oid = d.objid
      JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
     WHERE d.classid = 'pg_catalog.pg_proc'::regclass
       AND d.refclassid = 'pg_catalog.pg_extension'::regclass
       AND d.refobjid = vector_extension
       AND d.deptype = 'e'
  LOOP
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION %I.%I(%s) TO %I',
      vector_function.schema_name,
      vector_function.function_name,
      vector_function.arguments,
      connector_role
    );
  END LOOP;
END
$$;
