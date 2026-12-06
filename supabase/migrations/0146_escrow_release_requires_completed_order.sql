-- Escrow may be released only after the buyer (or authorized admin) has
-- completed the order through the lifecycle engine.
-- Keep this condition inside the atomic claim so direct RPC callers and
-- concurrent cron workers cannot pay out an unfinished order.

CREATE OR REPLACE FUNCTION public.release_escrow_order(
  p_order_id UUID,
  p_conf_id TEXT,
  p_payout INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claimed INTEGER;
BEGIN
  IF p_payout IS NULL OR p_payout < 0 THEN
    RAISE EXCEPTION 'payout must be >= 0';
  END IF;

  UPDATE public.orders
     SET escrow_released_at = now(),
         payment_status = 'released'
   WHERE id = p_order_id
     AND payment_status = 'escrow'
     AND escrow_released_at IS NULL
     AND status = 'COMPLETED'
   RETURNING 1 INTO v_claimed;

  IF v_claimed IS NULL THEN
    RETURN 0;
  END IF;

  UPDATE public.confectioners
     SET balance = COALESCE(balance, 0) + p_payout,
         "totalEarnings" = COALESCE("totalEarnings", 0) + p_payout
   WHERE id = p_conf_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'confectioner not found: %', p_conf_id;
  END IF;

  RETURN 1;
END;
$$;

REVOKE ALL ON FUNCTION public.release_escrow_order(UUID, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_escrow_order(UUID, TEXT, INTEGER)
  TO service_role;

COMMENT ON FUNCTION public.release_escrow_order(UUID, TEXT, INTEGER) IS
  'Atomic escrow release and confectioner credit; only COMPLETED orders are eligible.';
