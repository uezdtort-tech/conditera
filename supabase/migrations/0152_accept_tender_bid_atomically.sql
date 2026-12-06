-- Atomically accept one tender bid, reject competing bids and close the tender.
-- The owner check is repeated inside the transaction; callers cannot accept another user's tender.
CREATE OR REPLACE FUNCTION public.accept_tender_bid(
  p_tender_id text,
  p_bid_id text,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tender public.price_inquiries%ROWTYPE;
  v_bid public.tender_bids%ROWTYPE;
BEGIN
  SELECT *
    INTO v_tender
    FROM public.price_inquiries
   WHERE id = p_tender_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TENDER_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  IF v_tender."userId"::text <> p_actor_user_id::text THEN
    RAISE EXCEPTION 'TENDER_OWNER_REQUIRED' USING ERRCODE = '42501';
  END IF;

  IF v_tender.status IN ('closed', 'cancelled')
     OR (v_tender.deadline IS NOT NULL AND v_tender.deadline <= now()) THEN
    RAISE EXCEPTION 'TENDER_CLOSED_OR_EXPIRED' USING ERRCODE = 'P0001';
  END IF;

  SELECT *
    INTO v_bid
    FROM public.tender_bids
   WHERE id = p_bid_id
     AND "tenderId" = p_tender_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TENDER_BID_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  IF v_bid.status <> 'pending' THEN
    RAISE EXCEPTION 'TENDER_BID_ALREADY_FINALIZED' USING ERRCODE = 'P0001';
  END IF;

  -- Both bid updates run while the parent tender is still open, satisfying
  -- the write guard trigger. The parent is closed only after all bids settle.
  UPDATE public.tender_bids
     SET status = 'accepted', "updatedAt" = now()
   WHERE id = p_bid_id;

  UPDATE public.tender_bids
     SET status = 'rejected', "updatedAt" = now()
   WHERE "tenderId" = p_tender_id
     AND id <> p_bid_id
     AND status = 'pending';

  UPDATE public.price_inquiries
     SET status = 'closed', "updatedAt" = now()
   WHERE id = p_tender_id;

  RETURN jsonb_build_object(
    'tenderId', p_tender_id,
    'bidId', p_bid_id,
    'confectionerId', v_bid."confectionerId",
    'price', v_bid.price,
    'status', 'accepted'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.accept_tender_bid(text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_tender_bid(text, text, uuid) TO service_role;
