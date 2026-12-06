-- 0158_user_city_preferences.sql
-- Profile-owned favorite cities and multi-city search scope.
BEGIN;

CREATE TABLE IF NOT EXISTS public.profile_city_preferences (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  city_id TEXT NOT NULL REFERENCES public.cities(id) ON DELETE CASCADE,
  is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
  include_in_search BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, city_id),
  CONSTRAINT profile_city_preferences_nonempty CHECK (is_favorite OR include_in_search)
);

CREATE INDEX IF NOT EXISTS profile_city_preferences_search_idx
  ON public.profile_city_preferences (user_id, include_in_search)
  WHERE include_in_search = TRUE;

ALTER TABLE public.profile_city_preferences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS profile_city_preferences_owner_all ON public.profile_city_preferences;
CREATE POLICY profile_city_preferences_owner_all
  ON public.profile_city_preferences
  FOR ALL TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

GRANT SELECT, INSERT, UPDATE, DELETE ON public.profile_city_preferences TO authenticated, service_role;

COMMIT;
