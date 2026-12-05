-- 0139_refund_rpcs_and_financial_ledger.sql
-- Complete the refund and platform-ledger schema used by the live webhook
-- and refund routes. All money values in application tables are whole RUB;
-- provider webhook amounts are integer kopecks.

BEGIN;

CREATE TABLE IF NOT EXISTS public.yookassa_refund_events (
  refund_id TEXT PRIMARY KEY,
  payment_id UUID NOT NULL REFERENCES public.payments(id),
  amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.yookassa_refund_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.yookassa_refund_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.yookassa_refund_events TO service_role;

CREATE TABLE IF NOT EXISTS public.financial_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  entry_type TEXT NOT NULL CHECK (entry_type IN (
    'payment_created', 'payment_succeeded', 'payment_canceled',
    'refund_requested', 'refund_sent', 'refund_send_failed',
    'refund_confirmed', 'adjustment'
  )),
  amount NUMERIC NOT NULL,
  currency TEXT NOT NULL DEFAULT 'RUB',
  payment_id UUID REFERENCES public.payments(id),
  order_id UUID,
  refund_id UUID REFERENCES public.refunds(id),
  actor_id UUID,
  idempotency_key TEXT,
  metadata JSONB
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_financial_ledger_idem_key
  ON public.financial_ledger(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_financial_ledger_payment ON public.financial_ledger(payment_id);
CREATE INDEX IF NOT EXISTS idx_financial_ledger_order ON public.financial_ledger(order_id);
CREATE INDEX IF NOT EXISTS idx_financial_ledger_refund ON public.financial_ledger(refund_id);
CREATE INDEX IF NOT EXISTS idx_financial_ledger_created ON public.financial_ledger(created_at DESC);

ALTER TABLE public.financial_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.financial_ledger FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.financial_ledger TO service_role;

CREATE OR REPLACE FUNCTION public.reject_financial_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'financial_ledger is append-only';
END;
$$;
REVOKE ALL ON FUNCTION public.reject_financial_ledger_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS financial_ledger_append_only ON public.financial_ledger;
CREATE TRIGGER financial_ledger_append_only
  BEFORE UPDATE OR DELETE ON public.financial_ledger
  FOR EACH ROW EXECUTE FUNCTION public.reject_financial_ledger_mutation();

CREATE OR REPLACE FUNCTION public.reserve_refund(
  p_payment_id UUID,
  p_amount NUMERIC
)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new NUMERIC;
BEGIN
  IF p_payment_id IS NULL OR p_amount IS NULL OR p_amount <= 0
     OR p_amount <> trunc(p_amount) THEN
    RAISE EXCEPTION 'refund amount must be a positive whole RUB amount';
  END IF;

  UPDATE public.payments
     SET refund_amount = COALESCE(refund_amount, 0) + p_amount,
         updated_at = NOW()
   WHERE id = p_payment_id
     AND status = 'succeeded'
     AND COALESCE(refund_amount, 0) + p_amount <= amount
  RETURNING refund_amount INTO v_new;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_LIMIT: payment missing, not succeeded, or refundable balance exceeded';
  END IF;

  RETURN v_new;
END;
$$;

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
  v_existing_payment UUID;
  v_existing_amount INTEGER;
  v_refund_rubles INTEGER;
  v_total_rubles INTEGER;
  v_payment_amount INTEGER;
  v_inserted BOOLEAN;
BEGIN
  IF p_payment_id IS NULL OR p_refund_id IS NULL OR btrim(p_refund_id) = ''
     OR p_amount_kopecks IS NULL OR p_amount_kopecks <= 0
     OR p_amount_kopecks % 100 <> 0 THEN
    RAISE EXCEPTION 'invalid YooKassa refund arguments; amount must be positive whole RUB in kopecks';
  END IF;

  INSERT INTO public.yookassa_refund_events(refund_id, payment_id, amount_kopecks)
  VALUES (p_refund_id, p_payment_id, p_amount_kopecks)
  ON CONFLICT (refund_id) DO NOTHING
  RETURNING TRUE INTO v_inserted;

  IF v_inserted IS DISTINCT FROM TRUE THEN
    SELECT e.payment_id, e.amount_kopecks
      INTO v_existing_payment, v_existing_amount
      FROM public.yookassa_refund_events e
     WHERE e.refund_id = p_refund_id;

    IF v_existing_payment IS DISTINCT FROM p_payment_id
       OR v_existing_amount IS DISTINCT FROM p_amount_kopecks THEN
      RAISE EXCEPTION 'refund idempotency key reused with different payment or amount';
    END IF;

    SELECT COALESCE(p.refund_amount, 0), p.amount
      INTO v_total_rubles, v_payment_amount
      FROM public.payments p
     WHERE p.id = p_payment_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'payment % not found', p_payment_id;
    END IF;

    RETURN QUERY SELECT TRUE, v_total_rubles * 100,
                        (v_total_rubles >= v_payment_amount);
    RETURN;
  END IF;

  v_refund_rubles := p_amount_kopecks / 100;

  UPDATE public.payments p
     SET refund_amount = COALESCE(p.refund_amount, 0) + v_refund_rubles,
         status = CASE
           WHEN COALESCE(p.refund_amount, 0) + v_refund_rubles >= p.amount
             THEN 'refunded'::public.payment_status
           ELSE p.status
         END,
         updated_at = NOW()
   WHERE p.id = p_payment_id
     AND COALESCE(p.refund_amount, 0) + v_refund_rubles <= p.amount
  RETURNING p.refund_amount, p.amount
    INTO v_total_rubles, v_payment_amount;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'refund total exceeds payment amount or payment % not found', p_payment_id;
  END IF;

  RETURN QUERY SELECT FALSE, v_total_rubles * 100,
                      (v_total_rubles >= v_payment_amount);
END;
$$;

CREATE OR REPLACE FUNCTION public.record_financial_entry(
  p_entry_type TEXT,
  p_amount NUMERIC,
  p_currency TEXT DEFAULT 'RUB',
  p_payment_id UUID DEFAULT NULL,
  p_order_id UUID DEFAULT NULL,
  p_refund_id UUID DEFAULT NULL,
  p_actor_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_id FROM public.financial_ledger
     WHERE idempotency_key = p_idempotency_key;
    IF v_id IS NOT NULL THEN
      RETURN v_id;
    END IF;
  END IF;

  INSERT INTO public.financial_ledger
    (entry_type, amount, currency, payment_id, order_id, refund_id,
     actor_id, idempotency_key, metadata)
  VALUES
    (p_entry_type, p_amount, p_currency, p_payment_id, p_order_id, p_refund_id,
     p_actor_id, p_idempotency_key, p_metadata)
  ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL AND p_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_id FROM public.financial_ledger
     WHERE idempotency_key = p_idempotency_key;
  END IF;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_refund(UUID, NUMERIC)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_yookassa_refund(UUID, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_financial_entry(TEXT, NUMERIC, TEXT, UUID, UUID, UUID, UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_refund(UUID, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_yookassa_refund(UUID, TEXT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_financial_entry(TEXT, NUMERIC, TEXT, UUID, UUID, UUID, UUID, TEXT, JSONB)
  TO service_role;

COMMENT ON TABLE public.financial_ledger IS
  'Append-only журнал финансовых фактов; не двигает деньги. amount — знаковая сумма в RUB.';
COMMENT ON COLUMN public.financial_ledger.idempotency_key IS
  'Дедупликация финансовых событий; повторный ключ не создаёт вторую запись.';
COMMENT ON FUNCTION public.apply_yookassa_refund(UUID, TEXT, INTEGER) IS
  'Идемпотентное применение webhook refund.succeeded; дедуп по refund id, сумма не может превысить платеж. service_role only.';

COMMIT;
