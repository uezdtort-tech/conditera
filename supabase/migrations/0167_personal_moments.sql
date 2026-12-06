-- 0167_personal_moments.sql
-- Приватный календарь значимых событий пользователя.
-- Не создаёт общедоступный профиль контактов и не передаёт данные в маркетплейс.

CREATE TABLE IF NOT EXISTS public.personal_moments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  occasion_key TEXT NOT NULL CHECK (occasion_key IN (
    'birthday', 'anniversary', 'family_gathering', 'wedding',
    'friend_meeting', 'corporate', 'holiday', 'other'
  )),
  person_label TEXT CHECK (person_label IS NULL OR length(btrim(person_label)) <= 80),
  relationship_key TEXT CHECK (relationship_key IS NULL OR relationship_key IN (
    'family', 'partner', 'friend', 'colleague', 'acquaintance', 'other'
  )),
  event_date DATE NOT NULL,
  repeat_yearly BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned', 'completed', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_personal_moments_user_date
  ON public.personal_moments (user_id, event_date ASC)
  WHERE status <> 'archived';

CREATE INDEX IF NOT EXISTS idx_personal_moments_user_status_date
  ON public.personal_moments (user_id, status, event_date ASC);

ALTER TABLE public.personal_moments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS personal_moments_select_own ON public.personal_moments;
CREATE POLICY personal_moments_select_own ON public.personal_moments
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS personal_moments_insert_own ON public.personal_moments;
CREATE POLICY personal_moments_insert_own ON public.personal_moments
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS personal_moments_update_own ON public.personal_moments;
CREATE POLICY personal_moments_update_own ON public.personal_moments
  FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS personal_moments_delete_own ON public.personal_moments;
CREATE POLICY personal_moments_delete_own ON public.personal_moments
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.personal_moments TO authenticated;
GRANT ALL ON public.personal_moments TO service_role;

COMMENT ON TABLE public.personal_moments IS
  'Личные даты и события пользователя. Записи доступны только владельцу; не являются контактной базой или публичным профилем.';
COMMENT ON COLUMN public.personal_moments.person_label IS
  'Необязательная подпись человека в личном календаре, без телефона, email и иных контактных данных.';
