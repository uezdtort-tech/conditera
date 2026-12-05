-- 0147: serialize YooKassa refund webhooks before writing the idempotency ledger.
-- Lock the payment first so concurrent refund IDs observe the committed balance.
-- Provider amounts are kopecks; payments.refund_amount and payments.amount are RUB.

BEGIN;

CREATE OR REPLACE FUNCTION public.apply_yookassa_refund(
  p_payment_id UUID,
  p_refund_id TEXT,
  p_amount_kopecks INTEGER
)
RETURNS TABLE (
  already_processed BOOLEAN,
  total_refunded_kopecks INTEGER,
  fully_refunded BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment_amount NUMERIC;
  v_refund_amount NUMERIC;
  v_existing_payment UUID;
  v_existing_amount INTEGER;
  v_refund_rubles INTEGER;
BEGIN
  IF p_payment_id IS NULL OR p_refund_id IS NULL OR btrim(p_refund_id) = ''
     OR p_amount_kopecks IS NULL OR p_amount_kopecks <= 0
     OR p_amount_kopecks % 100 <> 0 THEN
    RAISE EXCEPTION 'invalid YooKassa refund arguments; amount must be positive whole RUB in kopecks'
      USING ERRCODE = '22023';
  END IF;

  -- This is the serialization point. Never create an event before acquiring it.
  SELECT p.amount, COALESCE(p.refund_amount, 0)
    INTO v_payment_amount, v_refund_amount
    FROM public.payments p
   WHERE p.id = p_payment_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment % not found', p_payment_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT e.payment_id, e.amount_kopecks
    INTO v_existing_payment, v_existing_amount
    FROM public.yookassa_refund_events e
   WHERE e.refund_id = p_refund_id;

  IF FOUND THEN
    IF v_existing_payment IS DISTINCT FROM p_payment_id
       OR v_existing_amount IS DISTINCT FROM p_amount_kopecks THEN
      RAISE EXCEPTION 'refund idempotency key reused with different payment or amount'
        USING ERRCODE = '23505';
    END IF;

    RETURN QUERY SELECT TRUE, ROUND(v_refund_amount * 100)::INTEGER,
                        (v_refund_amount >= v_payment_amount);
    RETURN;
  END IF;

  v_refund_rubles := p_amount_kopecks / 100;
  IF v_refund_amount + v_refund_rubles > v_payment_amount THEN
    RAISE EXCEPTION 'cumulative refund exceeds payment amount'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.yookassa_refund_events(refund_id, payment_id, amount_kopecks)
  VALUES (p_refund_id, p_payment_id, p_amount_kopecks);

  UPDATE public.payments p
     SET refund_amount = v_refund_amount + v_refund_rubles,
         status = CASE
           WHEN v_refund_amount + v_refund_rubles >= v_payment_amount
             THEN 'refunded'::public.payment_status
           ELSE p.status
         END,
         updated_at = NOW()
   WHERE p.id = p_payment_id;

  RETURN QUERY SELECT FALSE, ((v_refund_amount + v_refund_rubles) * 100)::INTEGER,
                      (v_refund_amount + v_refund_rubles >= v_payment_amount);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_yookassa_refund(UUID, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_yookassa_refund(UUID, TEXT, INTEGER)
  TO service_role;

COMMENT ON FUNCTION public.apply_yookassa_refund(UUID, TEXT, INTEGER) IS
  'Idempotent YooKassa refund webhook. Locks payment before ledger insert; serializes distinct refund IDs and rejects cumulative over-refund with SQLSTATE 23514.';

COMMIT;
