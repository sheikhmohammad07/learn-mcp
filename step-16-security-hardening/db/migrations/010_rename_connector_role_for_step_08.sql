DO $$
DECLARE
  legacy_role_exists boolean;
  step_eight_role_exists boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_07_connector')
    INTO legacy_role_exists;
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_08_connector')
    INTO step_eight_role_exists;

  IF legacy_role_exists AND NOT step_eight_role_exists THEN
    ALTER ROLE stockroom_step_07_connector RENAME TO stockroom_step_08_connector;
  ELSIF NOT legacy_role_exists AND step_eight_role_exists THEN
    RETURN;
  ELSE
    RAISE EXCEPTION 'Expected exactly one connector role to rename for Step 08';
  END IF;
END
$$;
