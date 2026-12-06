-- RECIPE-02: фактический выход готовой продукции по производственной партии.
-- Аддитивная миграция: существующие партии сохраняют planned_qty/planned_unit.
ALTER TABLE public.recipe_production_batches
  ADD COLUMN IF NOT EXISTS actual_qty NUMERIC(12,3),
  ADD COLUMN IF NOT EXISTS actual_unit TEXT,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'recipe_production_batches_actual_qty_positive'
       AND conrelid = 'public.recipe_production_batches'::regclass
  ) THEN
    ALTER TABLE public.recipe_production_batches
      ADD CONSTRAINT recipe_production_batches_actual_qty_positive
      CHECK (actual_qty IS NULL OR actual_qty > 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'recipe_production_batches_actual_pair'
       AND conrelid = 'public.recipe_production_batches'::regclass
  ) THEN
    ALTER TABLE public.recipe_production_batches
      ADD CONSTRAINT recipe_production_batches_actual_pair
      CHECK (
        (actual_qty IS NULL AND actual_unit IS NULL)
        OR (actual_qty IS NOT NULL AND actual_unit IS NOT NULL AND btrim(actual_unit) <> '')
      );
  END IF;
END $$;

COMMENT ON COLUMN public.recipe_production_batches.actual_qty IS
  'Фактический выход готовой продукции; вводится владельцем при завершении партии';
COMMENT ON COLUMN public.recipe_production_batches.actual_unit IS
  'Единица фактического выхода партии';
COMMENT ON COLUMN public.recipe_production_batches.completed_at IS
  'Время подтверждения фактического выхода и завершения партии';
