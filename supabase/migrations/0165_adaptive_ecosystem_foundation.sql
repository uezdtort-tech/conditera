-- 0165_adaptive_ecosystem_foundation.sql
-- Базовый слой адаптивной экосистемы: явное согласие, минимальные события,
-- предложения функций и персональная раскладка интерфейса.
-- Сырые поисковые запросы, тексты диалогов и персональные данные третьих лиц
-- здесь не хранятся.

CREATE TABLE IF NOT EXISTS public.adaptive_user_preferences (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  personalization_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  activity_history_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  assistant_personalization_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  consent_version TEXT,
  consented_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT adaptive_preferences_consent_consistency CHECK (
    (personalization_enabled = FALSE AND activity_history_enabled = FALSE
      AND assistant_personalization_enabled = FALSE)
    OR consented_at IS NOT NULL
  )
);

CREATE TABLE IF NOT EXISTS public.adaptive_activity_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL CHECK (event_key IN (
    'category_viewed',
    'product_viewed',
    'confectioner_viewed',
    'search_performed',
    'assistant_topic_selected',
    'feature_used',
    'order_flow_started',
    'event_planning_started'
  )),
  subject_type TEXT CHECK (subject_type IS NULL OR subject_type IN (
    'category', 'product', 'confectioner', 'feature', 'workflow'
  )),
  subject_id TEXT CHECK (subject_id IS NULL OR length(subject_id) <= 128),
  source TEXT NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'assistant', 'system')),
  safe_context JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(safe_context) = 'object' AND pg_column_size(safe_context) <= 4096),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_adaptive_events_user_time
  ON public.adaptive_activity_events (user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_adaptive_events_user_key_time
  ON public.adaptive_activity_events (user_id, event_key, occurred_at DESC);

CREATE TABLE IF NOT EXISTS public.adaptive_feature_suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  feature_key TEXT NOT NULL CHECK (feature_key ~ '^[a-z][a-z0-9_.-]{1,79}$'),
  reason_code TEXT NOT NULL CHECK (reason_code ~ '^[a-z][a-z0-9_.-]{1,79}$'),
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'accepted', 'dismissed', 'snoozed', 'withdrawn')),
  presentation JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(presentation) = 'object' AND pg_column_size(presentation) <= 4096),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_adaptive_suggestions_user_status
  ON public.adaptive_feature_suggestions (user_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_adaptive_suggestions_one_open_feature
  ON public.adaptive_feature_suggestions (user_id, feature_key)
  WHERE status = 'proposed';

CREATE TABLE IF NOT EXISTS public.adaptive_dashboard_layouts (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role_context TEXT NOT NULL CHECK (role_context ~ '^[A-Z_]{2,40}$'),
  layout JSONB NOT NULL DEFAULT '{"version":1,"widgets":[]}'::jsonb
    CHECK (
      jsonb_typeof(layout) = 'object'
      AND pg_column_size(layout) <= 16384
      AND layout ? 'version'
      AND layout ? 'widgets'
      AND jsonb_typeof(layout->'widgets') = 'array'
    ),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, role_context)
);

ALTER TABLE public.adaptive_user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.adaptive_activity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.adaptive_feature_suggestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.adaptive_dashboard_layouts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS adaptive_preferences_select_own ON public.adaptive_user_preferences;
CREATE POLICY adaptive_preferences_select_own ON public.adaptive_user_preferences
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS adaptive_preferences_insert_own ON public.adaptive_user_preferences;
CREATE POLICY adaptive_preferences_insert_own ON public.adaptive_user_preferences
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS adaptive_preferences_update_own ON public.adaptive_user_preferences;
CREATE POLICY adaptive_preferences_update_own ON public.adaptive_user_preferences
  FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS adaptive_events_select_own ON public.adaptive_activity_events;
CREATE POLICY adaptive_events_select_own ON public.adaptive_activity_events
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS adaptive_events_insert_own ON public.adaptive_activity_events;
CREATE POLICY adaptive_events_insert_own ON public.adaptive_activity_events
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS adaptive_events_delete_own ON public.adaptive_activity_events;
CREATE POLICY adaptive_events_delete_own ON public.adaptive_activity_events
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS adaptive_suggestions_select_own ON public.adaptive_feature_suggestions;
CREATE POLICY adaptive_suggestions_select_own ON public.adaptive_feature_suggestions
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS adaptive_layout_select_own ON public.adaptive_dashboard_layouts;
CREATE POLICY adaptive_layout_select_own ON public.adaptive_dashboard_layouts
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS adaptive_layout_insert_own ON public.adaptive_dashboard_layouts;
CREATE POLICY adaptive_layout_insert_own ON public.adaptive_dashboard_layouts
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS adaptive_layout_update_own ON public.adaptive_dashboard_layouts;
CREATE POLICY adaptive_layout_update_own ON public.adaptive_dashboard_layouts
  FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS adaptive_layout_delete_own ON public.adaptive_dashboard_layouts;
CREATE POLICY adaptive_layout_delete_own ON public.adaptive_dashboard_layouts
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE ON public.adaptive_user_preferences TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.adaptive_activity_events TO authenticated;
GRANT SELECT ON public.adaptive_feature_suggestions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.adaptive_dashboard_layouts TO authenticated;
GRANT ALL ON public.adaptive_user_preferences TO service_role;
GRANT ALL ON public.adaptive_activity_events TO service_role;
GRANT ALL ON public.adaptive_feature_suggestions TO service_role;
GRANT ALL ON public.adaptive_dashboard_layouts TO service_role;

COMMENT ON TABLE public.adaptive_user_preferences IS
  'Явные настройки персонализации. Все механизмы адаптации выключены до согласия пользователя.';
COMMENT ON TABLE public.adaptive_activity_events IS
  'Минимальные события для адаптации интерфейса; запрещено сохранять исходные поисковые запросы и тексты диалогов.';
COMMENT ON TABLE public.adaptive_feature_suggestions IS
  'Предложения новых функций пользователю; принятие и изменение статуса выполняются доверенным серверным API.';
COMMENT ON TABLE public.adaptive_dashboard_layouts IS
  'Персональная раскладка разрешённых UI-компонентов по активной роли пользователя.';
