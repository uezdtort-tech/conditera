-- Real tender fields and durable confectioner bids.
-- PostgreSQL 17 compatible; safe to apply to existing installations.
ALTER TABLE public.price_inquiries
  ADD COLUMN IF NOT EXISTS "guestCount" integer,
  ADD COLUMN IF NOT EXISTS budget numeric(12,2),
  ADD COLUMN IF NOT EXISTS deadline timestamptz,
  ADD COLUMN IF NOT EXISTS city text,
  ADD COLUMN IF NOT EXISTS category text;

ALTER TABLE public.price_inquiries
  ADD CONSTRAINT price_inquiries_guest_count_positive
    CHECK ("guestCount" IS NULL OR "guestCount" BETWEEN 1 AND 1000),
  ADD CONSTRAINT price_inquiries_budget_nonnegative
    CHECK (budget IS NULL OR budget BETWEEN 0 AND 10000000);

CREATE TABLE IF NOT EXISTS public.tender_bids (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "tenderId" text NOT NULL REFERENCES public.price_inquiries(id) ON DELETE CASCADE,
  "confectionerId" text NOT NULL REFERENCES public.confectioners(id) ON DELETE CASCADE,
  price numeric(12,2) NOT NULL CHECK (price > 0 AND price <= 10000000),
  message text CHECK (message IS NULL OR char_length(message) <= 2000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','withdrawn')),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tender_bids_tender_confectioner_unique UNIQUE ("tenderId", "confectionerId")
);

CREATE INDEX IF NOT EXISTS tender_bids_tender_created_idx
  ON public.tender_bids ("tenderId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS tender_bids_confectioner_created_idx
  ON public.tender_bids ("confectionerId", "createdAt" DESC);

ALTER TABLE public.tender_bids ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.guard_and_count_tender_bid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1
      FROM public.price_inquiries
     WHERE id = NEW."tenderId" AND status <> 'closed'
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'TENDER_CLOSED_OR_NOT_FOUND'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  NEW."updatedAt" := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.count_new_tender_bid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.price_inquiries
     SET "responsesCount" = "responsesCount" + 1,
         status = CASE WHEN status = 'pending' THEN 'responded' ELSE status END,
         "updatedAt" = now()
   WHERE id = NEW."tenderId";
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tender_bids_guard_before_write ON public.tender_bids;
CREATE TRIGGER tender_bids_guard_before_write
BEFORE INSERT OR UPDATE ON public.tender_bids
FOR EACH ROW EXECUTE FUNCTION public.guard_and_count_tender_bid();

DROP TRIGGER IF EXISTS tender_bids_count_after_insert ON public.tender_bids;
CREATE TRIGGER tender_bids_count_after_insert
AFTER INSERT ON public.tender_bids
FOR EACH ROW EXECUTE FUNCTION public.count_new_tender_bid();

REVOKE ALL ON public.tender_bids FROM anon, authenticated;
GRANT ALL ON public.tender_bids TO service_role;
