-- Repair legacy SQL-seeded auth.users rows before GoTrue reads them.
-- GoTrue scans nullable token columns into strings; NULL values make admin
-- get/update-user calls fail with "Database error loading user".
DO $$
DECLARE
  token_column text;
  instance_type text;
BEGIN
  IF to_regclass('auth.users') IS NULL THEN
    RAISE NOTICE 'auth.users is not present; skipping GoTrue row repair';
    RETURN;
  END IF;

  SELECT data_type INTO instance_type
  FROM information_schema.columns
  WHERE table_schema = 'auth'
    AND table_name = 'users'
    AND column_name = 'instance_id';

  IF instance_type = 'uuid' THEN
    UPDATE auth.users
    SET instance_id = '00000000-0000-0000-0000-000000000000'::uuid
    WHERE instance_id IS NULL;
  ELSIF instance_type IN ('text', 'character varying') THEN
    UPDATE auth.users
    SET instance_id = '00000000-0000-0000-0000-000000000000'
    WHERE instance_id IS NULL;
  END IF;

  UPDATE auth.users
  SET aud = COALESCE(aud, 'authenticated'),
      role = COALESCE(role, 'authenticated'),
      raw_app_meta_data = COALESCE(raw_app_meta_data, '{"provider":"email","providers":["email"]}'::jsonb),
      raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb),
      is_super_admin = COALESCE(is_super_admin, false)
  WHERE aud IS NULL
     OR role IS NULL
     OR raw_app_meta_data IS NULL
     OR raw_user_meta_data IS NULL
     OR is_super_admin IS NULL;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'auth' AND table_name = 'users' AND column_name = 'confirmed_at'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'auth' AND table_name = 'users' AND column_name = 'email_confirmed_at'
  ) THEN
    UPDATE auth.users
    SET confirmed_at = COALESCE(confirmed_at, email_confirmed_at)
    WHERE confirmed_at IS NULL AND email_confirmed_at IS NOT NULL;
  END IF;

  FOREACH token_column IN ARRAY ARRAY[
    'confirmation_token',
    'recovery_token',
    'email_change_token',
    'email_change',
    'email_change_token_new',
    'email_change_token_current',
    'phone_change',
    'phone_change_token',
    'reauthentication_token',
    'action_token'
  ] LOOP
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'auth'
        AND table_name = 'users'
        AND column_name = token_column
    ) THEN
      EXECUTE format(
        'UPDATE auth.users SET %1$I = %2$L WHERE %1$I IS NULL',
        token_column,
        ''
      );
    END IF;
  END LOOP;
END
$$;
