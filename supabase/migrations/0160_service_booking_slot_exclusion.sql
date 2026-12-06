-- 0160_service_booking_slot_exclusion.sql
-- Atomic time-slot reservations for every provider resource used by a service.
-- Different service products can run in parallel; shared animator/room/equipment
-- keys are reserved together and cannot be double-booked.
BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE public.service_products
  ADD COLUMN IF NOT EXISTS booking_resource_key TEXT,
  ADD COLUMN IF NOT EXISTS booking_resource_keys TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE public.service_products
  DROP CONSTRAINT IF EXISTS service_products_booking_resource_key_nonempty;
ALTER TABLE public.service_products
  ADD CONSTRAINT service_products_booking_resource_key_nonempty
  CHECK (
    (booking_resource_key IS NULL OR length(trim(booking_resource_key)) BETWEEN 1 AND 120)
    AND cardinality(booking_resource_keys) <= 10
  );

ALTER TABLE public.service_bookings
  ADD COLUMN IF NOT EXISTS slot_start_at TIMESTAMP WITHOUT TIME ZONE,
  ADD COLUMN IF NOT EXISTS slot_end_at TIMESTAMP WITHOUT TIME ZONE,
  ADD COLUMN IF NOT EXISTS resource_key TEXT,
  ADD COLUMN IF NOT EXISTS resource_keys TEXT[] NOT NULL DEFAULT '{}';

-- Backfill old rows conservatively. Invalid/missing legacy times reserve the
-- full day rather than creating a false gap that could permit double booking.
WITH normalized AS (
  SELECT
    booking.id,
    COALESCE(booking.provider_id, service.provider_id) AS provider_id,
    COALESCE(
      NULLIF(service.booking_resource_keys, '{}'::text[]),
      CASE WHEN NULLIF(trim(service.booking_resource_key), '') IS NOT NULL
        THEN ARRAY[trim(service.booking_resource_key)]
        ELSE ARRAY[COALESCE(service.id::text, 'legacy:' || COALESCE(booking.provider_id::text, booking.id::text))]
      END
    ) AS resource_keys,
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
SET provider_id = normalized.provider_id,
    resource_keys = normalized.resource_keys,
    resource_key = normalized.resource_keys[1],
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
  AND (booking.provider_id IS NULL OR booking.resource_key IS NULL OR booking.resource_keys = '{}'::text[]
       OR booking.slot_start_at IS NULL OR booking.slot_end_at IS NULL);

ALTER TABLE public.service_bookings
  ALTER COLUMN resource_key SET NOT NULL,
  ALTER COLUMN resource_keys SET NOT NULL,
  ALTER COLUMN slot_start_at SET NOT NULL,
  ALTER COLUMN slot_end_at SET NOT NULL;

ALTER TABLE public.service_bookings
  DROP CONSTRAINT IF EXISTS service_bookings_slot_positive;
ALTER TABLE public.service_bookings
  ADD CONSTRAINT service_bookings_slot_positive
  CHECK (slot_end_at > slot_start_at AND slot_end_at <= slot_start_at + INTERVAL '24 hours');

CREATE TABLE IF NOT EXISTS public.service_booking_resource_reservations (
  booking_id UUID NOT NULL REFERENCES public.service_bookings(id) ON DELETE CASCADE,
  provider_id UUID NOT NULL,
  resource_key TEXT NOT NULL,
  slot_start_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
  slot_end_at TIMESTAMP WITHOUT TIME ZONE NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (booking_id, resource_key),
  CONSTRAINT service_booking_resource_slot_positive
    CHECK (slot_end_at > slot_start_at AND slot_end_at <= slot_start_at + INTERVAL '24 hours')
);

ALTER TABLE public.service_booking_resource_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.service_booking_resource_reservations FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.service_booking_resource_reservations TO service_role;

-- Backfill the internal reservation ledger from existing bookings.
INSERT INTO public.service_booking_resource_reservations
  (booking_id, provider_id, resource_key, slot_start_at, slot_end_at, status)
SELECT DISTINCT booking.id, booking.provider_id, resources.resource_key,
       booking.slot_start_at, booking.slot_end_at, booking.status
  FROM public.service_bookings booking
 CROSS JOIN LATERAL (SELECT DISTINCT unnest(booking.resource_keys) AS resource_key) resources
 WHERE booking.provider_id IS NOT NULL
ON CONFLICT (booking_id, resource_key) DO NOTHING;

-- Existing active collisions are never silently cancelled.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.service_booking_resource_reservations a
      JOIN public.service_booking_resource_reservations b
        ON b.provider_id = a.provider_id
       AND b.resource_key = a.resource_key
       AND b.booking_id > a.booking_id
       AND b.status IN ('pending', 'confirmed')
       AND a.status IN ('pending', 'confirmed')
       AND tsrange(a.slot_start_at, a.slot_end_at, '[)') &&
           tsrange(b.slot_start_at, b.slot_end_at, '[)')
  ) THEN
    RAISE EXCEPTION 'service bookings contain overlapping active resource reservations; reconcile before applying exclusion constraint';
  END IF;
END $$;

ALTER TABLE public.service_booking_resource_reservations
  DROP CONSTRAINT IF EXISTS service_booking_resource_slot_excl;
ALTER TABLE public.service_booking_resource_reservations
  ADD CONSTRAINT service_booking_resource_slot_excl
  EXCLUDE USING gist (
    provider_id WITH =,
    resource_key WITH =,
    tsrange(slot_start_at, slot_end_at, '[)') WITH &&
  )
  WHERE (status IN ('pending', 'confirmed'));

-- Resource assignments are immutable while a service has active bookings.
CREATE OR REPLACE FUNCTION public.guard_service_product_resource_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF cardinality(NEW.booking_resource_keys) > 10
     OR EXISTS (
       SELECT 1 FROM unnest(NEW.booking_resource_keys) AS resource_key
        WHERE resource_key IS NULL OR length(trim(resource_key)) = 0 OR length(trim(resource_key)) > 120
     ) THEN
    RAISE EXCEPTION 'service must declare at most ten non-empty resource keys of 120 characters or less'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE' AND (
       NEW.booking_resource_key IS DISTINCT FROM OLD.booking_resource_key
       OR NEW.booking_resource_keys IS DISTINCT FROM OLD.booking_resource_keys
     ) THEN
    IF EXISTS (
      SELECT 1 FROM public.service_bookings
       WHERE service_product_id = OLD.id
         AND status IN ('pending', 'confirmed')
    ) THEN
      RAISE EXCEPTION 'cannot change service resources while active bookings exist'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_service_product_resource_change ON public.service_products;
CREATE TRIGGER trg_guard_service_product_resource_change
  BEFORE INSERT OR UPDATE OF booking_resource_key, booking_resource_keys
  ON public.service_products
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_service_product_resource_change();

-- Service bookings are read through authenticated API routes; all writes use
-- service_role so callers cannot bypass slot validation or status transitions.
ALTER TABLE public.service_bookings ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE ON public.service_bookings FROM anon, authenticated;
GRANT SELECT ON public.service_bookings TO authenticated;
GRANT ALL ON public.service_bookings TO service_role;
DROP POLICY IF EXISTS service_bookings_select_participants ON public.service_bookings;
CREATE POLICY service_bookings_select_participants
  ON public.service_bookings
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR provider_id = auth.uid());

CREATE OR REPLACE FUNCTION public.set_service_booking_slot()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  parsed_start TIME;
  parsed_end TIME;
  service_provider UUID;
  service_resource_keys TEXT[];
BEGIN
  SELECT provider_id,
         CASE
           WHEN cardinality(booking_resource_keys) > 0 THEN booking_resource_keys
           WHEN NULLIF(trim(booking_resource_key), '') IS NOT NULL THEN ARRAY[trim(booking_resource_key)]
           ELSE ARRAY[id::text]
         END
    INTO service_provider, service_resource_keys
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
  SELECT ARRAY(
    SELECT DISTINCT trim(resource_key)
      FROM unnest(service_resource_keys) AS resource_key
     WHERE trim(resource_key) <> ''
     ORDER BY trim(resource_key)
  ) INTO NEW.resource_keys;
  IF cardinality(NEW.resource_keys) = 0 THEN
    RAISE EXCEPTION 'service must reserve at least one resource'
      USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(NEW.resource_keys) AS resource_key WHERE length(resource_key) > 120) THEN
    RAISE EXCEPTION 'booking resource key exceeds 120 characters'
      USING ERRCODE = '23514';
  END IF;
  NEW.resource_key := NEW.resource_keys[1];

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

CREATE OR REPLACE FUNCTION public.sync_service_booking_resource_reservations()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.service_booking_resource_reservations
   WHERE booking_id = NEW.id;

  INSERT INTO public.service_booking_resource_reservations
    (booking_id, provider_id, resource_key, slot_start_at, slot_end_at, status)
  SELECT NEW.id, NEW.provider_id, resource_key,
         NEW.slot_start_at, NEW.slot_end_at, NEW.status
    FROM unnest(NEW.resource_keys) AS resource_key;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_service_bookings_set_slot ON public.service_bookings;
CREATE TRIGGER trg_service_bookings_set_slot
  BEFORE INSERT OR UPDATE OF service_product_id, provider_id, booking_date, start_time, end_time, resource_key, resource_keys, slot_start_at, slot_end_at
  ON public.service_bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.set_service_booking_slot();

DROP TRIGGER IF EXISTS trg_service_bookings_sync_resources ON public.service_bookings;
CREATE TRIGGER trg_service_bookings_sync_resources
  AFTER INSERT OR UPDATE OF service_product_id, provider_id, booking_date, start_time, end_time, resource_key, resource_keys, slot_start_at, slot_end_at, status
  ON public.service_bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_service_booking_resource_reservations();

COMMIT;
