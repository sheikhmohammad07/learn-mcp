DO $$
DECLARE
  legacy_role_exists boolean;
  step_nine_role_exists boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_08_connector')
    INTO legacy_role_exists;
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_09_connector')
    INTO step_nine_role_exists;

  IF legacy_role_exists AND NOT step_nine_role_exists THEN
    ALTER ROLE stockroom_step_08_connector RENAME TO stockroom_step_09_connector;
  ELSIF NOT legacy_role_exists AND step_nine_role_exists THEN
    RETURN;
  ELSE
    RAISE EXCEPTION 'Expected exactly one connector role to rename for Step 09';
  END IF;
END
$$;
