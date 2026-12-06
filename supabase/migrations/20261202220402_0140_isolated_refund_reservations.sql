-- 0140_isolated_refund_reservations.sql
-- Separate temporary refund reservations from confirmed provider refunds.
-- This removes the webhook/API race where a webhook could add a confirmed
-- refund on top of a temporary amount stored in payments.refund_amount.

BEGIN;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS refund_reserved_amount INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payments_refund_reserved_nonnegative'
      AND conrelid = 'public.payments'::regclass
  ) THEN
    ALTER TABLE public.payments
      ADD CONSTRAINT payments_refund_reserved_nonnegative
      CHECK (refund_reserved_amount >= 0) NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.refund_reservations (
  reservation_id UUID PRIMARY KEY,
  payment_id UUID NOT NULL REFERENCES public.payments(id),
  refund_id UUID REFERENCES public.refunds(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_refund_reservations_payment_active
  ON public.refund_reservations(payment_id, created_at)
  WHERE released_at IS NULL;

ALTER TABLE public.refund_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.refund_reservations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.refund_reservations TO service_role;

CREATE TABLE IF NOT EXISTS public.db_only_refund_events (
  refund_id UUID PRIMARY KEY REFERENCES public.refunds(id),
  payment_id UUID NOT NULL REFERENCES public.payments(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.db_only_refund_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.db_only_refund_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.db_only_refund_events TO service_role;

-- Replace the previous aggregate-only reservation RPC with a per-operation
-- reservation identity. Repeated calls with the same id are idempotent.
DROP FUNCTION IF EXISTS public.reserve_refund(UUID, NUMERIC);
CREATE OR REPLACE FUNCTION public.reserve_refund(
  p_payment_id UUID,
  p_amount NUMERIC,
  p_reservation_id UUID
)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing_payment UUID;
  v_existing_amount INTEGER;
  v_new_reserved INTEGER;
  v_confirmed INTEGER;
  v_total INTEGER;
BEGIN
  IF p_payment_id IS NULL OR p_reservation_id IS NULL
     OR p_amount IS NULL OR p_amount <= 0 OR p_amount <> trunc(p_amount) THEN
    RAISE EXCEPTION 'invalid refund reservation arguments';
  END IF;

  INSERT INTO public.refund_reservations(reservation_id, payment_id, amount)
  VALUES (p_reservation_id, p_payment_id, p_amount::INTEGER)
  ON CONFLICT (reservation_id) DO NOTHING;

  IF NOT FOUND THEN
    SELECT payment_id, amount INTO v_existing_payment, v_existing_amount
      FROM public.refund_reservations
     WHERE reservation_id = p_reservation_id;
    IF v_existing_payment IS DISTINCT FROM p_payment_id
       OR v_existing_amount IS DISTINCT FROM p_amount::INTEGER THEN
      RAISE EXCEPTION 'refund reservation id reused with different payment or amount';
    END IF;
    SELECT COALESCE(refund_amount, 0), COALESCE(refund_reserved_amount, 0)
      INTO v_confirmed, v_new_reserved
      FROM public.payments WHERE id = p_payment_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'payment % not found', p_payment_id;
    END IF;
    RETURN v_confirmed + v_new_reserved;
  END IF;

  UPDATE public.payments
     SET refund_reserved_amount = COALESCE(refund_reserved_amount, 0) + p_amount::INTEGER,
         updated_at = NOW()
   WHERE id = p_payment_id
     AND status = 'succeeded'
     AND COALESCE(refund_amount, 0)
         + COALESCE(refund_reserved_amount, 0)
         + p_amount::INTEGER <= amount
  RETURNING refund_reserved_amount, COALESCE(refund_amount, 0) + refund_reserved_amount
    INTO v_new_reserved, v_total;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_LIMIT: payment missing, not succeeded, or refundable balance exceeded';
  END IF;

  RETURN v_total;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_refund_reservation(p_reservation_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment_id UUID;
  v_amount INTEGER;
  v_released_at TIMESTAMPTZ;
  v_remaining INTEGER;
BEGIN
  SELECT payment_id, amount, released_at
    INTO v_payment_id, v_amount, v_released_at
    FROM public.refund_reservations
   WHERE reservation_id = p_reservation_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'refund reservation % not found', p_reservation_id;
  END IF;

  IF v_released_at IS NOT NULL THEN
    SELECT refund_reserved_amount INTO v_remaining
      FROM public.payments WHERE id = v_payment_id;
    RETURN COALESCE(v_remaining, 0);
  END IF;

  UPDATE public.payments
     SET refund_reserved_amount = refund_reserved_amount - v_amount,
         updated_at = NOW()
   WHERE id = v_payment_id
     AND refund_reserved_amount >= v_amount
  RETURNING refund_reserved_amount INTO v_remaining;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'refund reservation aggregate is inconsistent for payment %', v_payment_id;
  END IF;

  UPDATE public.refund_reservations
     SET released_at = NOW()
   WHERE reservation_id = p_reservation_id;

  RETURN v_remaining;
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_db_only_refund(
  p_payment_id UUID,
  p_refund_id UUID,
  p_reservation_id UUID
)
RETURNS TABLE(total_refunded INTEGER, fully_refunded BOOLEAN, already_processed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_reservation public.refund_reservations%ROWTYPE;
  v_total INTEGER;
  v_amount INTEGER;
  v_inserted BOOLEAN;
BEGIN
  SELECT * INTO v_reservation
    FROM public.refund_reservations
   WHERE reservation_id = p_reservation_id
   FOR UPDATE;

  IF NOT FOUND OR v_reservation.payment_id <> p_payment_id THEN
    RAISE EXCEPTION 'refund reservation not found or payment mismatch';
  END IF;

  INSERT INTO public.db_only_refund_events(refund_id, payment_id, amount)
  VALUES (p_refund_id, p_payment_id, v_reservation.amount)
  ON CONFLICT (refund_id) DO NOTHING
  RETURNING TRUE INTO v_inserted;

  IF v_inserted IS DISTINCT FROM TRUE THEN
    SELECT COALESCE(refund_amount, 0), amount INTO v_total, v_amount
      FROM public.payments WHERE id = p_payment_id;
    RETURN QUERY SELECT v_total, (v_total >= v_amount), TRUE;
    RETURN;
  END IF;

  UPDATE public.payments
     SET refund_amount = COALESCE(refund_amount, 0) + v_reservation.amount,
         refund_reserved_amount = refund_reserved_amount - v_reservation.amount,
         status = CASE
           WHEN COALESCE(refund_amount, 0) + v_reservation.amount >= amount
             THEN 'refunded'::public.payment_status
           ELSE status
         END,
         updated_at = NOW()
   WHERE id = p_payment_id
     AND refund_reserved_amount >= v_reservation.amount
     AND COALESCE(refund_amount, 0) + v_reservation.amount <= amount
  RETURNING refund_amount, amount INTO v_total, v_amount;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DB-only refund exceeds remaining amount or reservation is inconsistent';
  END IF;

  UPDATE public.refund_reservations
     SET released_at = COALESCE(released_at, NOW()),
         refund_id = p_refund_id
   WHERE reservation_id = p_reservation_id;

  RETURN QUERY SELECT v_total, (v_total >= v_amount), FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_refund(UUID, NUMERIC, UUID)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_refund_reservation(UUID)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_db_only_refund(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_refund(UUID, NUMERIC, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_refund_reservation(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_db_only_refund(UUID, UUID, UUID) TO service_role;

COMMENT ON COLUMN public.payments.refund_reserved_amount IS
  'Временные суммы возвратов в целых рублях; не смешивать с refund_amount, который содержит только подтверждённые возвраты.';

COMMIT;
