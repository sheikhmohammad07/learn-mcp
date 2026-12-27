DO $$
DECLARE
  previous_role_exists boolean;
  step_sixteen_role_exists boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_15_connector')
    INTO previous_role_exists;
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step_16_connector')
    INTO step_sixteen_role_exists;

  IF previous_role_exists AND NOT step_sixteen_role_exists THEN
    ALTER ROLE stockroom_step_15_connector RENAME TO stockroom_step_16_connector;
  ELSIF NOT previous_role_exists AND step_sixteen_role_exists THEN
    RETURN;
  ELSE
    RAISE EXCEPTION 'Expected exactly one connector role to rename for Step 16';
  END IF;
END
$$;