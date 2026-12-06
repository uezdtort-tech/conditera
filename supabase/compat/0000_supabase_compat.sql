-- ============================================================================
-- 0000_supabase_compat.sql — Supabase-совместимый слой для vanilla PostgreSQL.
--
-- Применяется ПЕРЕД supabase/migrations/* (см. scripts/db/setup.mjs).
-- Цель: локальный/самостоятельный PostgreSQL без Docker и Supabase-стека:
--   * схемы auth / storage / extensions (на них ссылаются миграции и RLS);
--   * роли anon / authenticated / service_role (NOLOGIN; service_role BYPASSRLS);
--   * Supabase-совместимая auth.users (минимальные поля для локального seed и GoTrue);
--   * SQL-функции auth.uid() / auth.role() / auth.jwt() — из request.jwt.claims,
--     которые выставляет PostgREST-шим (src/app/rest/v1/...);
--   * стабы storage.buckets / storage.objects + storage.foldername();
--   * сид стандартных бакетов (включая 'media', которую использует /api/cms/media).
--
-- Идемпотентен: повторный запуск безопасен.
-- ============================================================================

-- ===== 1. Схемы =====
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE SCHEMA IF NOT EXISTS extensions;

COMMENT ON SCHEMA auth IS 'Совместимость с Supabase GoTrue: стаб auth.users + JWT-функции (локальный рантайм)';
COMMENT ON SCHEMA storage IS 'Совместимость с Supabase Storage: реестр бакетов/объектов (файлы лежат в upload/storage/)';

-- ===== 2. Роли (anon / authenticated / service_role) =====
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
END
$$;

-- service_role обходит RLS всегда (даже если роль создалась раньше без флага)
ALTER ROLE service_role BYPASSRLS;

GRANT USAGE ON SCHEMA public, auth, storage, extensions TO anon, authenticated, service_role;
GRANT ALL ON SCHEMA auth, storage TO service_role;

-- ===== 3. Стаб auth.users =====
-- Состав колонок = супerset того, что использует seed_vitrine.sql (INSERT INTO
-- auth.users: instance_id, id, aud, role, email, encrypted_password,
-- email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at,
-- updated_at) + поля, которые читает/пишет GoTrue-совместимый код.
CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id uuid DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  aud text DEFAULT 'authenticated'::text,
  role text DEFAULT 'authenticated'::text,
  email text UNIQUE,
  encrypted_password text,
  email_confirmed_at timestamptz DEFAULT now(),
  confirmed_at timestamptz GENERATED ALWAYS AS (email_confirmed_at) STORED,
  invited_at timestamptz,
  confirmation_token text,
  recovery_token text,
  email_change text,
  email_change_token text,
  email_change_token_new text,
  email_change_token_current text,
  phone_change text,
  phone_change_token text,
  action_token text,
  reauthentication_token text,
  phone text,
  phone_confirmed_at timestamptz,
  last_sign_in_at timestamptz,
  raw_app_meta_data jsonb DEFAULT '{}'::jsonb,
  raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
  is_sso_user boolean DEFAULT false,
  is_super_admin boolean DEFAULT false,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  deleted_at timestamptz
);

-- ===== 3.1. Self-heal auth.users (PG17-рантайм, урок первого прогона PG17) =====
-- Если auth.users уже создан ДРУГИМ bootstrap-ом (единый Supabase Runtime на
-- PG17, старая версия compat-слоя), CREATE TABLE IF NOT EXISTS — no-op, и
-- отсутствующие колонки не появятся: первый же INSERT demo-юзеров падает
-- с «column "email_confirmed_at" of relation "users" does not exist».
-- ADD COLUMN IF NOT EXISTS идемпотентно доуплотняет схему до контракта,
-- который использует код и seed_vitrine.sql (совпадает с блоком CREATE выше).
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS instance_id uuid DEFAULT '00000000-0000-0000-0000-000000000000'::uuid;

-- GoTrue сравнивает instance_id как UUID. Старый shim-тип text несовместим
-- с реальными Auth-запросами, поэтому нормализуем только валидные UUID-значения.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'auth' AND table_name = 'users'
       AND column_name = 'instance_id' AND data_type <> 'uuid'
  ) THEN
    ALTER TABLE auth.users
      ALTER COLUMN instance_id TYPE uuid
      USING NULLIF(instance_id::text, '')::uuid;
  END IF;
END$$;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS aud text DEFAULT 'authenticated'::text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS role text DEFAULT 'authenticated'::text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS encrypted_password text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz DEFAULT now();
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS confirmed_at timestamptz GENERATED ALWAYS AS (email_confirmed_at) STORED;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS invited_at timestamptz;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS confirmation_token text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS recovery_token text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_change text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_change_token text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_change_token_new text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_change_token_current text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_change text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_change_token text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS action_token text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS reauthentication_token text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS last_sign_in_at timestamptz;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS raw_app_meta_data jsonb DEFAULT '{}'::jsonb;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS raw_user_meta_data jsonb DEFAULT '{}'::jsonb;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS is_sso_user boolean DEFAULT false;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS is_super_admin boolean DEFAULT false;
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

-- GoTrue scans these token/change fields into non-null Go strings. Older
-- compatibility bootstraps created them nullable, so existing demo/system
-- users could make admin password migration fail with "converting NULL to
-- string is unsupported". Normalize old rows and preserve GoTrue defaults.
UPDATE auth.users SET
  confirmation_token = COALESCE(confirmation_token, ''),
  recovery_token = COALESCE(recovery_token, ''),
  email_change = COALESCE(email_change, ''),
  email_change_token = COALESCE(email_change_token, ''),
  email_change_token_new = COALESCE(email_change_token_new, ''),
  email_change_token_current = COALESCE(email_change_token_current, ''),
  phone_change = COALESCE(phone_change, ''),
  phone_change_token = COALESCE(phone_change_token, ''),
  action_token = COALESCE(action_token, ''),
  reauthentication_token = COALESCE(reauthentication_token, '');

ALTER TABLE auth.users
  ALTER COLUMN confirmation_token SET DEFAULT '',
  ALTER COLUMN confirmation_token SET NOT NULL,
  ALTER COLUMN recovery_token SET DEFAULT '',
  ALTER COLUMN recovery_token SET NOT NULL,
  ALTER COLUMN email_change SET DEFAULT '',
  ALTER COLUMN email_change SET NOT NULL,
  ALTER COLUMN email_change_token SET DEFAULT '',
  ALTER COLUMN email_change_token SET NOT NULL,
  ALTER COLUMN email_change_token_new SET DEFAULT '',
  ALTER COLUMN email_change_token_new SET NOT NULL,
  ALTER COLUMN email_change_token_current SET DEFAULT '',
  ALTER COLUMN email_change_token_current SET NOT NULL,
  ALTER COLUMN phone_change SET DEFAULT '',
  ALTER COLUMN phone_change SET NOT NULL,
  ALTER COLUMN phone_change_token SET DEFAULT '',
  ALTER COLUMN phone_change_token SET NOT NULL,
  ALTER COLUMN action_token SET DEFAULT '',
  ALTER COLUMN action_token SET NOT NULL,
  ALTER COLUMN reauthentication_token SET DEFAULT '',
  ALTER COLUMN reauthentication_token SET NOT NULL;

-- ===== 4. JWT-функции (источник — request.jwt.claims, выставляет шим) =====
-- auth.uid(): uuid текущего пользователя или NULL (аноним/нет claims).
-- null-safe: если GUC не установлен/пуст — NULL, не ошибку.
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT
    CASE
      WHEN coalesce(nullif(current_setting('request.jwt.claims', true), ''), '') = ''
        THEN NULL
      WHEN (coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'sub') IS NULL
        THEN NULL
      ELSE (coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'sub')::uuid
    END
$$;

CREATE OR REPLACE FUNCTION auth.role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT
    CASE
      WHEN coalesce(nullif(current_setting('request.jwt.claims', true), ''), '') = ''
        THEN 'anon'
      ELSE coalesce(
        coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'role',
        'anon'
      )
    END
$$;

CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT
    CASE
      WHEN coalesce(nullif(current_setting('request.jwt.claims', true), ''), '') = ''
        THEN '{}'::jsonb
      ELSE coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
    END
$$;

GRANT EXECUTE ON FUNCTION auth.uid(), auth.role(), auth.jwt() TO PUBLIC;

-- ===== 5. Стаб storage =====
CREATE TABLE IF NOT EXISTS storage.buckets (
  id text PRIMARY KEY,
  name text UNIQUE,
  public boolean DEFAULT false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text,
  name text,
  owner uuid,
  metadata jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

-- ===== 5.1. Self-heal storage (аналогично 3.1): таблица может существовать
-- в минимальном виде из другого bootstrap-а — доуплотняем до контракта. =====
ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS public boolean DEFAULT false;
ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS file_size_limit bigint;
ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS allowed_mime_types text[];
ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS bucket_id text;
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS owner uuid;
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS metadata jsonb;
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();

-- 0026 использует storage.foldername(name) в RLS-политиках
CREATE OR REPLACE FUNCTION storage.foldername(name text)
RETURNS text[]
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  _parts text[];
BEGIN
  IF name IS NULL THEN
    RETURN NULL;
  END IF;
  _parts := string_to_array(trim(name, '/'), '/');
  IF array_length(_parts, 1) < 2 THEN
    RETURN '{}';
  END IF;
  RETURN _parts[1 : array_length(_parts, 1) - 1];
END
$$;

GRANT ALL ON storage.buckets, storage.objects TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.buckets, storage.objects TO authenticated;
GRANT SELECT ON storage.buckets, storage.objects TO anon;

-- ===== 6. Сид бакетов =====
-- 6 из 0026 (RLS-политики ссылаются на эти id) + 'media' (использует
-- /api/cms/media) + 'chat' (вложения чата).
INSERT INTO storage.buckets (id, name, public, allowed_mime_types, created_at, updated_at)
VALUES
  ('avatars',        'avatars',        true,  ARRAY['image/jpeg','image/png','image/webp','image/gif'], now(), now()),
  ('covers',         'covers',         true,  ARRAY['image/jpeg','image/png','image/webp'],             now(), now()),
  ('portfolio',      'portfolio',      true,  ARRAY['image/jpeg','image/png','image/webp'],             now(), now()),
  ('product_images', 'product_images', true,  ARRAY['image/jpeg','image/png','image/webp','image/gif'], now(), now()),
  ('documents',      'documents',      false, ARRAY['application/pdf','image/jpeg','image/png'],        now(), now()),
  ('messages',       'messages',       false, ARRAY['image/jpeg','image/png','image/webp','video/mp4'], now(), now()),
  ('media',          'media',          true,  NULL,                                                     now(), now()),
  ('chat',           'chat',           false, NULL,                                                     now(), now())
ON CONFLICT (id) DO UPDATE
  SET public = EXCLUDED.public,
      allowed_mime_types = EXCLUDED.allowed_mime_types,
      updated_at = now();

-- ===== Готово =====

-- ===== 8. Бланкет-гранты service_role (семантика Supabase: служебный ключ
-- имеет полный доступ ко всему в public; миграции дают точечные гранты
-- anon/authenticated, а service_role в облаке получает их из базового шаблона) =====
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;
