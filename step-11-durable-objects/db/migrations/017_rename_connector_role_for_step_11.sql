DO $$
DECLARE
  previous_role_exists boolean;
  step_eleven_role_exists boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_10_connector')
    INTO previous_role_exists;
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_11_connector')
    INTO step_eleven_role_exists;

  IF previous_role_exists AND NOT step_eleven_role_exists THEN
    ALTER ROLE stockroom_step_10_connector RENAME TO stockroom_step_11_connector;
  ELSIF NOT previous_role_exists AND step_eleven_role_exists THEN
    RETURN;
  ELSE
    RAISE EXCEPTION 'Expected exactly one connector role to rename for Step 11';
  END IF;
END
$$;
