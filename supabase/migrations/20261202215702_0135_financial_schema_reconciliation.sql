-- 0135_financial_schema_reconciliation.sql
-- Reconcile the live Supabase PG17 schema with the application's canonical
-- money path without replaying the legacy Prisma shadow-auth migration 0017.
-- Existing business tables are empty in the target project; no historical
-- payment or balance backfill is performed here.

BEGIN;

-- Canonical confectioner business profile. Authentication remains exclusively
-- in auth.users; userId stores auth.users.id as text for the established join.
CREATE TABLE IF NOT EXISTS public.confectioners (
  id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "businessName" TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT NOT NULL,
  avatar TEXT NOT NULL,
  cover TEXT,
  city TEXT NOT NULL,
  location JSONB NOT NULL,
  rating DOUBLE PRECISION NOT NULL DEFAULT 0,
  "reviewsCount" INTEGER NOT NULL DEFAULT 0,
  "ordersCount" INTEGER NOT NULL DEFAULT 0,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  "verificationStatus" TEXT NOT NULL DEFAULT 'pending',
  "verifiedBy" TEXT,
  "verifiedAt" TIMESTAMP(3),
  "rejectionReason" TEXT,
  "trustLevel" TEXT NOT NULL DEFAULT 'NEW',
  tariff TEXT NOT NULL DEFAULT 'START',
  "legalInfo" JSONB NOT NULL,
  "taxMode" TEXT NOT NULL DEFAULT 'NPD',
  specialization TEXT[] DEFAULT ARRAY[]::TEXT[],
  "portfolioImages" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "followersCount" INTEGER NOT NULL DEFAULT 0,
  "responseTime" TEXT NOT NULL DEFAULT '',
  "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "selfPickup" BOOLEAN NOT NULL DEFAULT TRUE,
  "deliveryOptions" TEXT[] DEFAULT ARRAY['own']::TEXT[],
  "paymentSettings" JSONB,
  "ecoBadges" TEXT[] DEFAULT ARRAY[]::TEXT[],
  balance INTEGER NOT NULL DEFAULT 0,
  "totalEarnings" INTEGER NOT NULL DEFAULT 0,
  "monthlyEarnings" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS confectioners_user_id_unique
  ON public.confectioners ("userId");
CREATE UNIQUE INDEX IF NOT EXISTS confectioners_slug_unique
  ON public.confectioners (slug);
CREATE INDEX IF NOT EXISTS confectioners_city_idx
  ON public.confectioners (city);
CREATE INDEX IF NOT EXISTS confectioners_verified_idx
  ON public.confectioners (verified);

COMMENT ON TABLE public.confectioners IS
  'Бизнес-профили кондитеров. Идентичность пользователя хранится в auth.users; userId — текстовое представление auth.users.id.';

-- Append-only financial movement journal used by the atomic balance RPC.
CREATE TABLE IF NOT EXISTS public.confectioner_transactions (
  id TEXT PRIMARY KEY,
  "confectionerId" TEXT NOT NULL,
  type TEXT NOT NULL,
  amount INTEGER NOT NULL,
  description TEXT,
  "orderId" TEXT,
  "balanceAfter" INTEGER,
  metadata JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_conf_transactions_confectioner_created
  ON public.confectioner_transactions ("confectionerId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS idx_conf_transactions_order
  ON public.confectioner_transactions ("orderId")
  WHERE "orderId" IS NOT NULL;

ALTER TABLE public.confectioner_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.confectioner_transactions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.confectioner_transactions TO service_role;

-- Legacy payouts table retained because older admin/reporting code references it.
CREATE TABLE IF NOT EXISTS public.payouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  confectioner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'RUB',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled')),
  method TEXT NOT NULL DEFAULT 'card'
    CHECK (method IN ('card', 'sbp', 'bank_transfer')),
  destination JSONB NOT NULL,
  transaction_id TEXT,
  provider TEXT,
  fee_amount INTEGER DEFAULT 0,
  net_amount INTEGER NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  error_message TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payouts_confectioner_id ON public.payouts(confectioner_id);
CREATE INDEX IF NOT EXISTS idx_payouts_status ON public.payouts(status);
CREATE INDEX IF NOT EXISTS idx_payouts_requested_at ON public.payouts(requested_at DESC);

ALTER TABLE public.payouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payouts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.payouts TO service_role;

-- Order-level escrow and payout state is canonical on orders, not inferred
-- from provider payment rows or the legacy escrow_accounts scheduler table.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS payment_status public.payment_status NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS escrow_released_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS payout_transferred_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS payout_reserved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS payout_request_id UUID,
  ADD COLUMN IF NOT EXISTS tariff_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS commission_rate_snapshot DOUBLE PRECISION;

CREATE INDEX IF NOT EXISTS idx_orders_escrow_hold
  ON public.orders (created_at)
  WHERE payment_status = 'escrow' AND escrow_released_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_orders_payout_batch
  ON public.orders (confectioner_id)
  WHERE payment_status = 'released' AND payout_transferred_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_orders_payout_reserved
  ON public.orders (confectioner_id)
  WHERE payout_reserved_at IS NOT NULL AND payout_transferred_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_orders_payout_request
  ON public.orders (payout_request_id)
  WHERE payout_request_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_orders_payout_request'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT fk_orders_payout_request
      FOREIGN KEY (payout_request_id) REFERENCES public.payout_requests(id)
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'orders_total_nonnegative'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_total_nonnegative CHECK (total >= 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payments_amount_positive'
      AND conrelid = 'public.payments'::regclass
  ) THEN
    ALTER TABLE public.payments
      ADD CONSTRAINT payments_amount_positive CHECK (amount > 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'refunds_amount_nonnegative'
      AND conrelid = 'public.refunds'::regclass
  ) THEN
    ALTER TABLE public.refunds
      ADD CONSTRAINT refunds_amount_nonnegative CHECK (amount >= 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payout_requests_amount_positive'
      AND conrelid = 'public.payout_requests'::regclass
  ) THEN
    ALTER TABLE public.payout_requests
      ADD CONSTRAINT payout_requests_amount_positive CHECK (amount > 0) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payouts_amount_positive'
      AND conrelid = 'public.payouts'::regclass
  ) THEN
    ALTER TABLE public.payouts
      ADD CONSTRAINT payouts_amount_positive CHECK (amount > 0) NOT VALID;
  END IF;
END $$;

COMMENT ON COLUMN public.orders.payment_status IS
  'Каноническое денежное состояние заказа: pending → escrow → released | cancelled | refunded.';
COMMENT ON COLUMN public.orders.escrow_released_at IS
  'Момент атомарного начисления эскроу кондитеру.';
COMMENT ON COLUMN public.orders.payout_transferred_at IS
  'Момент подтверждения фактической выплаты кондитеру.';
COMMENT ON COLUMN public.orders.payout_reserved_at IS
  'Момент резервирования заказа под payout-заявку.';
COMMENT ON COLUMN public.orders.payout_request_id IS
  'Заявка payout_requests, зарезервировавшая этот заказ.';
COMMENT ON COLUMN public.payout_requests.amount IS
  'Сумма выплаты в целых рублях; wire-сумма платёжному провайдеру формируется отдельно в копейках.';

-- One atomic claim: only COMPLETED orders can release escrow. Balance and
-- immutable ledger entry commit or roll back together.
CREATE OR REPLACE FUNCTION public.release_escrow_order(
  p_order_id UUID,
  p_conf_id TEXT,
  p_payout INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claimed INTEGER;
  v_new_balance INTEGER;
BEGIN
  IF p_order_id IS NULL OR p_conf_id IS NULL OR btrim(p_conf_id) = ''
     OR p_payout IS NULL OR p_payout < 0 THEN
    RAISE EXCEPTION 'invalid escrow release arguments';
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
   WHERE id = p_conf_id
  RETURNING balance INTO v_new_balance;

  IF v_new_balance IS NULL THEN
    RAISE EXCEPTION 'confectioner not found: %', p_conf_id;
  END IF;

  INSERT INTO public.confectioner_transactions
    (id, "confectionerId", type, amount, "orderId", "balanceAfter", metadata)
  VALUES
    ('txn_' || replace(gen_random_uuid()::text, '-', ''),
     p_conf_id, 'escrow_release', p_payout, p_order_id::TEXT, v_new_balance,
     jsonb_build_object('source', 'release_escrow_order',
                        'order_id', p_order_id,
                        'payment_state', 'released'));

  RETURN 1;
END;
$$;

REVOKE ALL ON FUNCTION public.release_escrow_order(UUID, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_escrow_order(UUID, TEXT, INTEGER)
  TO service_role;

COMMENT ON FUNCTION public.release_escrow_order(UUID, TEXT, INTEGER) IS
  'Atomic escrow release: only COMPLETED orders; balance and append-only ledger are updated in one transaction. service_role only.';

-- All financial SECURITY DEFINER RPCs are service-role only.
DO $$
DECLARE fn RECORD;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'add_confectioner_balance',
        'deduct_confectioner_balance',
        'add_bonus_balance',
        'deduct_bonus_balance',
        'reserve_refund'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn.signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn.signature);
  END LOOP;
END $$;

COMMIT;
