-- 0142_payout_state_constraints.sql
-- Constrain payout request state and method to the values used by the API.
-- NOT VALID preserves legacy rows while enforcing every new/updated row.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payout_requests_status_check'
      AND conrelid = 'public.payout_requests'::regclass
  ) THEN
    ALTER TABLE public.payout_requests
      ADD CONSTRAINT payout_requests_status_check
      CHECK (status IN ('pending', 'approved', 'paid', 'rejected'))
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payout_requests_method_check'
      AND conrelid = 'public.payout_requests'::regclass
  ) THEN
    ALTER TABLE public.payout_requests
      ADD CONSTRAINT payout_requests_method_check
      CHECK (method IS NULL OR method IN ('card', 'sbp', 'bank_account'))
      NOT VALID;
  END IF;
END $$;

COMMENT ON CONSTRAINT payout_requests_status_check ON public.payout_requests IS
  'PAY-3: допустимые состояния заявки; переходы pending → approved → paid | rejected проверяются CAS в API.';
COMMENT ON CONSTRAINT payout_requests_method_check ON public.payout_requests IS
  'Допустимые методы выплаты: card, sbp, bank_account.';

COMMIT;
