-- 0166_adaptive_dismissed_suggestions.sql
-- Позволяет пользователю скрывать повторяющиеся предложения адаптивного пространства.

ALTER TABLE public.adaptive_profiles
  ADD COLUMN IF NOT EXISTS dismissed_widgets TEXT[] NOT NULL DEFAULT '{}'::text[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'adaptive_profiles_dismissed_widgets_limit'
      AND conrelid = 'public.adaptive_profiles'::regclass
  ) THEN
    ALTER TABLE public.adaptive_profiles
      ADD CONSTRAINT adaptive_profiles_dismissed_widgets_limit
      CHECK (cardinality(dismissed_widgets) <= 30);
  END IF;
END $$;

COMMENT ON COLUMN public.adaptive_profiles.dismissed_widgets IS
  'Ключи инструментов, предложения о которых пользователь явно скрыл; не влияют на доступность инструмента и могут быть сброшены настройками.';
