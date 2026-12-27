DO $$
DECLARE
  previous_role_exists boolean;
  step_fourteen_role_exists boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_13_connector')
    INTO previous_role_exists;
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_14_connector')
    INTO step_fourteen_role_exists;

  IF previous_role_exists AND NOT step_fourteen_role_exists THEN
    ALTER ROLE stockroom_step_13_connector RENAME TO stockroom_step_14_connector;
  ELSIF NOT previous_role_exists AND step_fourteen_role_exists THEN
    RETURN;
  ELSE
    RAISE EXCEPTION 'Expected exactly one connector role to rename for Step 14';
  END IF;
END
$$;
