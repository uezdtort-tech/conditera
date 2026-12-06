-- 0160_service_booking_slot_exclusion.sql
-- Prevent simultaneous active bookings of the same provider resource.
-- Different service products may run in parallel unless explicitly grouped by booking_resource_key.
-- Time values are local civil times for booking_date; date-only bookings reserve the whole day.
BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE public.service_products
  ADD COLUMN IF NOT EXISTS booking_resource_key TEXT;
ALTER TABLE public.service_products
  DROP CONSTRAINT IF EXISTS service_products_booking_resource_key_nonempty;
ALTER TABLE public.service_products
  ADD CONSTRAINT service_products_booking_resource_key_nonempty
  CHECK (booking_resource_key IS NULL OR length(trim(booking_resource_key)) BETWEEN 1 AND 120);

ALTER TABLE public.service_bookings
  ADD COLUMN IF NOT EXISTS slot_start_at TIMESTAMP WITHOUT TIME ZONE,
  ADD COLUMN IF NOT EXISTS slot_end_at TIMESTAMP WITHOUT TIME ZONE,
  ADD COLUMN IF NOT EXISTS resource_key TEXT;

-- Backfill old rows conservatively. Invalid/missing legacy times reserve the
-- full day rather than creating a false gap that could permit double booking.
WITH normalized AS (
  SELECT
    booking.id,
    COALESCE(NULLIF(trim(service.booking_resource_key), ''), service.id::text,
      'legacy:' || COALESCE(booking.provider_id::text, booking.id::text)) AS resource_key,
    CASE
      WHEN booking.start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
        THEN booking.start_time::time
      ELSE TIME '00:00'
    END AS start_at,
    CASE
      WHEN booking.end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
        THEN booking.end_time::time
      ELSE TIME '00:00'
    END AS end_at,
    (booking.start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AS has_start,
    (booking.end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') AS has_end
  FROM public.service_bookings booking
  LEFT JOIN public.service_products service ON service.id = booking.service_product_id
)
UPDATE public.service_bookings AS booking
SET resource_key = normalized.resource_key,
    slot_start_at = booking.booking_date::timestamp +
      CASE WHEN normalized.has_start AND normalized.has_end THEN normalized.start_at ELSE TIME '00:00' END,
    slot_end_at = CASE
      WHEN normalized.has_start AND normalized.has_end THEN
        booking.booking_date::timestamp + normalized.end_at +
          CASE WHEN normalized.end_at <= normalized.start_at THEN INTERVAL '1 day' ELSE INTERVAL '0' END
      ELSE booking.booking_date::timestamp + INTERVAL '1 day'
    END
FROM normalized
WHERE booking.id = normalized.id
  AND (booking.resource_key IS NULL OR booking.slot_start_at IS NULL OR booking.slot_end_at IS NULL);

ALTER TABLE public.service_bookings
  ALTER COLUMN resource_key SET NOT NULL,
  ALTER COLUMN slot_start_at SET NOT NULL,
  ALTER COLUMN slot_end_at SET NOT NULL;

ALTER TABLE public.service_bookings
  DROP CONSTRAINT IF EXISTS service_bookings_slot_positive;
ALTER TABLE public.service_bookings
  ADD CONSTRAINT service_bookings_slot_positive
  CHECK (slot_end_at > slot_start_at AND slot_end_at <= slot_start_at + INTERVAL '24 hours');

CREATE INDEX IF NOT EXISTS service_bookings_provider_resource_slot_idx
  ON public.service_bookings (provider_id, resource_key, booking_date)
  WHERE status IN ('pending', 'confirmed');

-- Do not silently cancel historical bookings to make the new constraint fit.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.service_bookings a
    JOIN public.service_bookings b
      ON b.provider_id = a.provider_id
     AND b.resource_key = a.resource_key
     AND b.id > a.id
     AND b.status IN ('pending', 'confirmed')
     AND a.status IN ('pending', 'confirmed')
     AND tsrange(a.slot_start_at, a.slot_end_at, '[)') &&
         tsrange(b.slot_start_at, b.slot_end_at, '[)')
    WHERE a.provider_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'service_bookings contains overlapping active resource slots; reconcile before applying exclusion constraint';
  END IF;
END $$;

ALTER TABLE public.service_bookings
  DROP CONSTRAINT IF EXISTS service_bookings_provider_slot_excl;
ALTER TABLE public.service_bookings
  ADD CONSTRAINT service_bookings_provider_slot_excl
  EXCLUDE USING gist (
    provider_id WITH =,
    resource_key WITH =,
    tsrange(slot_start_at, slot_end_at, '[)') WITH &&
  )
  WHERE (provider_id IS NOT NULL AND status IN ('pending', 'confirmed'));

CREATE OR REPLACE FUNCTION public.set_service_booking_slot()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  parsed_start TIME;
  parsed_end TIME;
  service_provider UUID;
  service_resource_key TEXT;
BEGIN
  SELECT provider_id,
         COALESCE(NULLIF(trim(booking_resource_key), ''), id::text)
    INTO service_provider, service_resource_key
    FROM public.service_products
   WHERE id = NEW.service_product_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'service product not found for booking'
      USING ERRCODE = '23503';
  END IF;

  IF NEW.provider_id IS NOT NULL AND NEW.provider_id <> service_provider THEN
    RAISE EXCEPTION 'booking provider does not own selected service product'
      USING ERRCODE = '23514';
  END IF;
  NEW.provider_id := service_provider;
  NEW.resource_key := service_resource_key;

  IF NEW.start_time IS NULL AND NEW.end_time IS NULL THEN
    NEW.slot_start_at := NEW.booking_date::timestamp;
    NEW.slot_end_at := NEW.booking_date::timestamp + INTERVAL '1 day';
    RETURN NEW;
  END IF;

  IF NEW.start_time IS NULL OR NEW.end_time IS NULL THEN
    RAISE EXCEPTION 'startTime and endTime must be provided together'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.start_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
     OR NEW.end_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
    RAISE EXCEPTION 'booking time must use HH:MM format'
      USING ERRCODE = '23514';
  END IF;

  parsed_start := NEW.start_time::time;
  parsed_end := NEW.end_time::time;
  IF parsed_start = parsed_end THEN
    RAISE EXCEPTION 'booking slot duration must be greater than zero'
      USING ERRCODE = '23514';
  END IF;

  NEW.slot_start_at := NEW.booking_date::timestamp + parsed_start;
  NEW.slot_end_at := NEW.booking_date::timestamp + parsed_end;
  IF NEW.slot_end_at < NEW.slot_start_at THEN
    NEW.slot_end_at := NEW.slot_end_at + INTERVAL '1 day';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_service_bookings_set_slot ON public.service_bookings;
CREATE TRIGGER trg_service_bookings_set_slot
  BEFORE INSERT OR UPDATE OF service_product_id, provider_id, booking_date, start_time, end_time
  ON public.service_bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.set_service_booking_slot();

COMMIT;
