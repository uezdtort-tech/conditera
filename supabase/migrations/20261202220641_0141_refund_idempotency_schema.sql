-- 0141_refund_idempotency_schema.sql
-- Bring the live refunds table in line with the idempotency contract already
-- used by /api/payment/refund.

BEGIN;

ALTER TABLE public.refunds
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_user_idempotency
  ON public.refunds(initiated_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_one_requested_per_payment
  ON public.refunds(payment_id)
  WHERE status = 'requested';

CREATE INDEX IF NOT EXISTS idx_refunds_initiated_by_created
  ON public.refunds(initiated_by, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_refunds_open_queue
  ON public.refunds(created_at DESC)
  WHERE status IN ('requested', 'processing');

COMMENT ON COLUMN public.refunds.idempotency_key IS
  'Ключ идемпотентности запроса возврата в рамках инициатора; повтор возвращает существующую заявку.';

COMMIT;
