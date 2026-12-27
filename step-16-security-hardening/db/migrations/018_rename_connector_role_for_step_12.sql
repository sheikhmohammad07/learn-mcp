DO $$
DECLARE
  previous_role_exists boolean;
  step_twelve_role_exists boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_11_connector')
    INTO previous_role_exists;
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_12_connector')
    INTO step_twelve_role_exists;

  IF previous_role_exists AND NOT step_twelve_role_exists THEN
    ALTER ROLE stockroom_step_11_connector RENAME TO stockroom_step_12_connector;
  ELSIF NOT previous_role_exists AND step_twelve_role_exists THEN
    RETURN;
  ELSE
    RAISE EXCEPTION 'Expected exactly one connector role to rename for Step 12';
  END IF;
END
$$;
