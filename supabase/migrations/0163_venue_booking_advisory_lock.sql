-- 0163_venue_booking_advisory_lock.sql
-- Serialize only inserts/updates for the same venue and event date before
-- the GiST exclusion check. This prevents concurrent exclusion-index deadlocks
-- while keeping other venues and dates independent.
BEGIN;

CREATE OR REPLACE FUNCTION public.lock_venue_booking_slot()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtext(NEW.venue_id::text),
    hashtext(NEW.event_date::text)
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_lock_venue_booking_slot ON public.venue_bookings;
CREATE TRIGGER trg_lock_venue_booking_slot
  BEFORE INSERT OR UPDATE OF venue_id, event_date, start_time, end_time, status
  ON public.venue_bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.lock_venue_booking_slot();

COMMENT ON FUNCTION public.lock_venue_booking_slot() IS
  'Serializes venue booking writes by venue/date before exclusion constraint evaluation; unrelated venues and dates remain concurrent';

NOTIFY pgrst, 'reload schema';
COMMIT;
