-- Serialize bid writes with tender closure and deadline transitions.
-- Re-check the parent row under lock for both inserts and updates.
CREATE OR REPLACE FUNCTION public.guard_and_count_tender_bid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  tender_is_open boolean;
BEGIN
  SELECT (status NOT IN ('closed', 'cancelled')
          AND (deadline IS NULL OR deadline > now()))
    INTO tender_is_open
    FROM public.price_inquiries
   WHERE id = NEW."tenderId"
   FOR UPDATE;

  IF NOT FOUND OR NOT COALESCE(tender_is_open, false) THEN
    RAISE EXCEPTION 'TENDER_CLOSED_OR_NOT_FOUND'
      USING ERRCODE = 'P0001';
  END IF;

  NEW."updatedAt" := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_and_count_tender_bid() FROM PUBLIC, anon, authenticated;
