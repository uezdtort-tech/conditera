-- Bridge a selected tender bid into the existing negotiation lifecycle.
-- The tender award is not an order and does not create or mark a payment.
ALTER TABLE public.inquiries
  ADD COLUMN IF NOT EXISTS source_tender_id text;

ALTER TABLE public.negotiations
  ADD COLUMN IF NOT EXISTS source_tender_bid_id text;

CREATE UNIQUE INDEX IF NOT EXISTS inquiries_source_tender_id_uidx
  ON public.inquiries (source_tender_id)
  WHERE source_tender_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS negotiations_source_tender_bid_id_uidx
  ON public.negotiations (source_tender_bid_id)
  WHERE source_tender_bid_id IS NOT NULL;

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
  v_confectioner_user_id uuid;
  v_inquiry_id uuid;
  v_negotiation_id uuid;
  v_existing_status text;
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

  -- Safe retry: a committed award always resolves to the same negotiation.
  SELECT n.id, n.status
    INTO v_negotiation_id, v_existing_status
    FROM public.negotiations n
   WHERE n.source_tender_bid_id = p_bid_id;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'tenderId', p_tender_id,
      'bidId', p_bid_id,
      'negotiationId', v_negotiation_id,
      'status', v_existing_status,
      'alreadyConverted', true
    );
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

  SELECT c."userId"::uuid
    INTO v_confectioner_user_id
    FROM public.confectioners c
   WHERE c.id = v_bid."confectionerId";

  IF v_confectioner_user_id IS NULL THEN
    RAISE EXCEPTION 'TENDER_CONFECTIONER_USER_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  -- The tender price is stored in RUB; negotiations.quoted_price is KOPECKS.
  IF v_bid.price <= 0 OR v_bid.price > 10000000 OR round(v_bid.price * 100) > 2147483647 THEN
    RAISE EXCEPTION 'TENDER_BID_PRICE_OUT_OF_RANGE' USING ERRCODE = '22003';
  END IF;

  INSERT INTO public.inquiries (
    user_id, event_type, servings, city, comment, estimated_price,
    status, expires_at, source_tender_id
  )
  VALUES (
    v_tender."userId"::uuid,
    COALESCE(NULLIF(v_tender.category, ''), 'custom_tender'),
    GREATEST(COALESCE(v_tender."guestCount", 8), 1),
    v_tender.city,
    v_tender.message,
    round(v_bid.price * 100)::integer,
    'open',
    now() + interval '14 days',
    p_tender_id
  )
  RETURNING id INTO v_inquiry_id;

  INSERT INTO public.negotiations (
    inquiry_id, user_id, confectioner_id,
    quoted_price, quoted_delivery_cost, quoted_items,
    status, quoted_at, valid_until, source_tender_bid_id
  )
  VALUES (
    v_inquiry_id,
    v_tender."userId"::uuid,
    v_confectioner_user_id,
    round(v_bid.price * 100)::integer,
    0,
    jsonb_build_object(
      'source', 'tender',
      'tenderId', p_tender_id,
      'bidId', p_bid_id,
      'category', v_tender.category,
      'description', v_tender.message,
      'guestCount', v_tender."guestCount",
      'city', v_tender.city,
      'deadline', v_tender.deadline,
      'budget', v_tender.budget,
      'confectionerMessage', v_bid.message,
      'specificationRequired', true
    ),
    'quoted',
    now(),
    now() + interval '14 days',
    p_bid_id
  )
  RETURNING id INTO v_negotiation_id;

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
    'confectionerUserId', v_confectioner_user_id,
    'price', v_bid.price,
    'negotiationId', v_negotiation_id,
    'status', 'quoted',
    'specificationRequired', true
  );
END;
$$;

REVOKE ALL ON FUNCTION public.accept_tender_bid(text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_tender_bid(text, text, uuid) TO service_role;
