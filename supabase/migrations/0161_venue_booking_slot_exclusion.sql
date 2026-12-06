-- 0161_venue_booking_slot_exclusion.sql
-- Serialize real venue reservations at the database boundary.
-- The API's read-before-insert overlap check is only a friendly early response;
-- this exclusion constraint is the final authority under concurrent requests.
BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE public.venue_bookings
  ADD COLUMN IF NOT EXISTS slot_start_at TIMESTAMP WITHOUT TIME ZONE,
  ADD COLUMN IF NOT EXISTS slot_end_at TIMESTAMP WITHOUT TIME ZONE;

-- Legacy bookings with missing or malformed time values conservatively occupy
-- the full event day. Existing overnight rows retain their cross-midnight span.
WITH normalized AS (
  SELECT id,
         CASE WHEN start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                   AND end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
              THEN start_time::time END AS starts_at,
         CASE WHEN start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                   AND end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
              THEN end_time::time END AS ends_at
    FROM public.venue_bookings
)
UPDATE public.venue_bookings booking
   SET slot_start_at = booking.event_date::timestamp +
         CASE WHEN normalized.starts_at IS NULL THEN TIME '00:00' ELSE normalized.starts_at END,
       slot_end_at = CASE
         WHEN normalized.starts_at IS NULL OR normalized.ends_at IS NULL
           THEN booking.event_date::timestamp + INTERVAL '1 day'
         ELSE booking.event_date::timestamp + normalized.ends_at +
           CASE WHEN normalized.ends_at <= normalized.starts_at THEN INTERVAL '1 day' ELSE INTERVAL '0' END
       END
  FROM normalized
 WHERE normalized.id = booking.id
   AND (booking.slot_start_at IS NULL OR booking.slot_end_at IS NULL);

ALTER TABLE public.venue_bookings
  ALTER COLUMN slot_start_at SET NOT NULL,
  ALTER COLUMN slot_end_at SET NOT NULL;

ALTER TABLE public.venue_bookings
  DROP CONSTRAINT IF EXISTS venue_bookings_slot_positive;
ALTER TABLE public.venue_bookings
  ADD CONSTRAINT venue_bookings_slot_positive
  CHECK (slot_end_at > slot_start_at AND slot_end_at <= slot_start_at + INTERVAL '24 hours');

-- Fail migration rather than silently cancelling or rewriting existing bookings.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.venue_bookings a
      JOIN public.venue_bookings b
        ON b.venue_id = a.venue_id
       AND b.id > a.id
       AND b.status IN ('pending', 'confirmed')
       AND a.status IN ('pending', 'confirmed')
       AND tsrange(a.slot_start_at, a.slot_end_at, '[)') &&
           tsrange(b.slot_start_at, b.slot_end_at, '[)')
  ) THEN
    RAISE EXCEPTION 'venue_bookings contain overlapping active reservations; reconcile before applying exclusion constraint';
  END IF;
END $$;

ALTER TABLE public.venue_bookings
  DROP CONSTRAINT IF EXISTS venue_bookings_slot_excl;
ALTER TABLE public.venue_bookings
  ADD CONSTRAINT venue_bookings_slot_excl
  EXCLUDE USING gist (
    venue_id WITH =,
    tsrange(slot_start_at, slot_end_at, '[)') WITH &&
  )
  WHERE (status IN ('pending', 'confirmed'));

CREATE OR REPLACE FUNCTION public.set_venue_booking_slot()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  parsed_start TIME;
  parsed_end TIME;
BEGIN
  -- As in the current API, a booking without both endpoints blocks the whole day.
  IF NEW.start_time IS NULL OR NEW.end_time IS NULL THEN
    NEW.slot_start_at := NEW.event_date::timestamp;
    NEW.slot_end_at := NEW.event_date::timestamp + INTERVAL '1 day';
    RETURN NEW;
  END IF;

  IF NEW.start_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
     OR NEW.end_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
    RAISE EXCEPTION 'venue booking time must use HH:MM format'
      USING ERRCODE = '23514';
  END IF;

  parsed_start := NEW.start_time::time;
  parsed_end := NEW.end_time::time;
  IF parsed_end <= parsed_start THEN
    RAISE EXCEPTION 'venue booking end time must be later than start time'
      USING ERRCODE = '23514';
  END IF;

  NEW.slot_start_at := NEW.event_date::timestamp + parsed_start;
  NEW.slot_end_at := NEW.event_date::timestamp + parsed_end;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_venue_bookings_set_slot ON public.venue_bookings;
CREATE TRIGGER trg_venue_bookings_set_slot
  BEFORE INSERT OR UPDATE OF event_date, start_time, end_time
  ON public.venue_bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.set_venue_booking_slot();

CREATE INDEX IF NOT EXISTS idx_venue_bookings_active_slot
  ON public.venue_bookings USING gist (
    venue_id,
    tsrange(slot_start_at, slot_end_at, '[)')
  )
  WHERE status IN ('pending', 'confirmed');

COMMENT ON CONSTRAINT venue_bookings_slot_excl ON public.venue_bookings IS
  'Prevents overlapping pending/confirmed reservations for the same venue under concurrent requests';

NOTIFY pgrst, 'reload schema';
COMMIT;
