-- 0148: keep GoTrue's auth.users contract valid for both legacy and new rows.
-- 0134 repaired NULL values once, but columns introduced by the compatibility
-- layer had no defaults. GoTrue's next signup could therefore create a row
-- whose token fields were NULL and fail its immediate user lookup.
BEGIN;

DO $$
DECLARE
  v_column TEXT;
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
         raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb);

  ALTER TABLE auth.users
    ALTER COLUMN instance_id SET DEFAULT '00000000-0000-0000-0000-000000000000',
    ALTER COLUMN aud SET DEFAULT 'authenticated',
    ALTER COLUMN role SET DEFAULT 'authenticated',
    ALTER COLUMN raw_app_meta_data SET DEFAULT '{"provider":"email","providers":["email"]}'::jsonb,
    ALTER COLUMN raw_user_meta_data SET DEFAULT '{}'::jsonb;

  -- Some minimal PG17 migration fixtures do not create GoTrue's optional
  -- boolean columns. Normalize and constrain them only when GoTrue owns them.
  FOREACH v_column IN ARRAY ARRAY['is_sso_user', 'is_super_admin'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'auth' AND table_name = 'users'
         AND column_name = v_column
    ) THEN
      EXECUTE format('UPDATE auth.users SET %1$I = COALESCE(%1$I, false)', v_column);
      EXECUTE format('ALTER TABLE auth.users ALTER COLUMN %I SET DEFAULT false', v_column);
    END IF;
  END LOOP;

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


COMMIT;
