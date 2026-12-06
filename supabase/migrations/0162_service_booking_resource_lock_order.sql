-- 0162_service_booking_resource_lock_order.sql
-- Acquire shared resource locks in a deterministic order before writing the
-- reservation ledger. Without this, two multi-resource bookings can each
-- hold one GiST exclusion-index conflict and wait on the other (40P01).
BEGIN;

CREATE OR REPLACE FUNCTION public.sync_service_booking_resource_reservations()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_resource_key TEXT;
BEGIN
  -- Serialize only bookings that share a concrete provider/resource pair.
  -- Sorted acquisition prevents cycles while independent game zones remain parallel.
  FOR v_resource_key IN
    SELECT DISTINCT resource_key
      FROM unnest(NEW.resource_keys) AS resource_key
     ORDER BY resource_key
  LOOP
    PERFORM pg_advisory_xact_lock(
      hashtext(NEW.provider_id::text),
      hashtext(v_resource_key)
    );
  END LOOP;

  DELETE FROM public.service_booking_resource_reservations
   WHERE booking_id = NEW.id;

  INSERT INTO public.service_booking_resource_reservations
    (booking_id, provider_id, resource_key, slot_start_at, slot_end_at, status)
  SELECT NEW.id, NEW.provider_id, resource_key,
         NEW.slot_start_at, NEW.slot_end_at, NEW.status
    FROM unnest(NEW.resource_keys) AS resource_key
   ORDER BY resource_key;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.sync_service_booking_resource_reservations() IS
  'Synchronizes active service resource reservations with sorted transaction-scoped advisory locks to avoid multi-resource booking deadlocks';

NOTIFY pgrst, 'reload schema';
COMMIT;
