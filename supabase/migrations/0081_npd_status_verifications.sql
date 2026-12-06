-- 0081_npd_status_verifications.sql
-- Аудит проверок статуса НПД через публичный API ФНС.
-- Не хранит секреты: у публичного метода ФНС нет API-ключа.

CREATE TABLE IF NOT EXISTS public.npd_status_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  inn TEXT NOT NULL CHECK (inn ~ '^[0-9]{12}$'),
  request_date DATE NOT NULL,
  status BOOLEAN NOT NULL,
  message TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_npd_status_checks_inn_date_checked
  ON public.npd_status_checks (inn, request_date, checked_at DESC);

CREATE INDEX IF NOT EXISTS idx_npd_status_checks_user_created
  ON public.npd_status_checks (user_id, created_at DESC);

ALTER TABLE public.npd_status_checks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS npd_status_checks_select_own ON public.npd_status_checks;
CREATE POLICY npd_status_checks_select_own
  ON public.npd_status_checks
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

GRANT SELECT ON public.npd_status_checks TO authenticated;
GRANT ALL ON public.npd_status_checks TO service_role;

COMMENT ON TABLE public.npd_status_checks IS
  'Аудит проверки статуса плательщика НПД через бесплатный публичный API ФНС. Запись создаётся сервером; пользователь читает только собственные проверки.';
