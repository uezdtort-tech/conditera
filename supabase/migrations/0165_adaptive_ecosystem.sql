-- Conditera Adaptive Ecosystem: privacy-first user-controlled workspace evolution.
CREATE TABLE IF NOT EXISTS public.adaptive_profiles (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  personalization_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  workspace_widgets JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT adaptive_workspace_widgets_is_array
    CHECK (jsonb_typeof(workspace_widgets) = 'array')
);

CREATE TABLE IF NOT EXISTS public.adaptive_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('catalog_search', 'assistant_topic', 'feature_used')),
  context_key TEXT NOT NULL CHECK (context_key ~ '^[a-z][a-z0-9_]{1,39}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_adaptive_events_user_recent
  ON public.adaptive_events (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_adaptive_events_user_context
  ON public.adaptive_events (user_id, event_type, context_key, created_at DESC);

ALTER TABLE public.adaptive_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.adaptive_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS adaptive_profiles_select_own ON public.adaptive_profiles;
CREATE POLICY adaptive_profiles_select_own
  ON public.adaptive_profiles FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS adaptive_events_select_own ON public.adaptive_events;
CREATE POLICY adaptive_events_select_own
  ON public.adaptive_events FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

GRANT SELECT ON public.adaptive_profiles, public.adaptive_events TO authenticated;
GRANT ALL ON public.adaptive_profiles, public.adaptive_events TO service_role;

COMMENT ON TABLE public.adaptive_profiles IS
  'Персональное рабочее пространство Conditera. Персонализация включается только явным согласием пользователя.';
COMMENT ON TABLE public.adaptive_events IS
  'Минимальные сигналы интересов без исходных поисковых фраз, текстов диалогов и персональных данных.';
