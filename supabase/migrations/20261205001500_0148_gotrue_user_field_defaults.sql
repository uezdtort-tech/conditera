-- 0148: keep GoTrue's auth.users contract valid for both legacy and new rows.
-- 0134 repaired NULL values once, but columns introduced by the compatibility
-- layer had no defaults. GoTrue's next signup could therefore create a row
-- whose token fields were NULL and fail its immediate user lookup.
BEGIN;

DO $$
DECLARE
  v_column TEXT;
  v_data_type TEXT;
  v_required_columns TEXT[] := ARRAY[
    'instance_id', 'aud', 'role', 'raw_app_meta_data', 'raw_user_meta_data',
    'is_sso_user', 'is_super_admin'
  ];
  v_token_columns TEXT[] := ARRAY[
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
  ];
BEGIN
  IF to_regclass('auth.users') IS NULL THEN
    RAISE NOTICE 'auth.users is not present; skipping GoTrue defaults';
    RETURN;
  END IF;

  UPDATE auth.users
     SET instance_id = COALESCE(instance_id, '00000000-0000-0000-0000-000000000000'::uuid),
         aud = COALESCE(aud, 'authenticated'),
         role = COALESCE(role, 'authenticated'),
         raw_app_meta_data = COALESCE(raw_app_meta_data, '{"provider":"email","providers":["email"]}'::jsonb),
         raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb),
         is_sso_user = COALESCE(is_sso_user, false),
         is_super_admin = COALESCE(is_super_admin, false);

  ALTER TABLE auth.users
    ALTER COLUMN instance_id SET DEFAULT '00000000-0000-0000-0000-000000000000',
    ALTER COLUMN aud SET DEFAULT 'authenticated',
    ALTER COLUMN role SET DEFAULT 'authenticated',
    ALTER COLUMN raw_app_meta_data SET DEFAULT '{"provider":"email","providers":["email"]}'::jsonb,
    ALTER COLUMN raw_user_meta_data SET DEFAULT '{}'::jsonb,
    ALTER COLUMN is_sso_user SET DEFAULT false,
    ALTER COLUMN is_super_admin SET DEFAULT false;

  FOREACH v_column IN ARRAY v_required_columns LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'auth' AND table_name = 'users'
         AND column_name = v_column
    ) THEN
      EXECUTE format('ALTER TABLE auth.users ALTER COLUMN %I SET NOT NULL', v_column);
    END IF;
  END LOOP;

  FOREACH v_column IN ARRAY v_token_columns LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'auth' AND table_name = 'users'
         AND column_name = v_column
    ) THEN
      EXECUTE format('UPDATE auth.users SET %1$I = %2$L WHERE %1$I IS NULL', v_column, '');
      EXECUTE format('ALTER TABLE auth.users ALTER COLUMN %I SET DEFAULT %L', v_column, '');
      EXECUTE format('ALTER TABLE auth.users ALTER COLUMN %I SET NOT NULL', v_column);
    END IF;
  END LOOP;
END
$$;

COMMENT ON TABLE auth.users IS
  'GoTrue-owned identity table. Compatibility defaults keep nullable legacy token fields from breaking new-user reads.';

COMMIT;
