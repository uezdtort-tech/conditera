-- 0136_atomic_balance_ledger.sql
-- Complete the financial RPC surface expected by payout APIs and make the
-- confectioner transaction journal append-only.

BEGIN;

CREATE OR REPLACE FUNCTION public.add_confectioner_balance(
  p_confectioner_id TEXT,
  p_amount INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_balance INTEGER;
BEGIN
  IF p_confectioner_id IS NULL OR btrim(p_confectioner_id) = ''
     OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'invalid balance credit arguments';
  END IF;

  UPDATE public.confectioners
     SET balance = COALESCE(balance, 0) + p_amount
   WHERE id = p_confectioner_id
  RETURNING balance INTO v_balance;

  IF v_balance IS NULL THEN
    RAISE EXCEPTION 'confectioner not found: %', p_confectioner_id;
  END IF;

  INSERT INTO public.confectioner_transactions
    (id, "confectionerId", type, amount, "balanceAfter", metadata)
  VALUES
    ('txn_' || replace(gen_random_uuid()::text, '-', ''),
     p_confectioner_id, 'payout_reject_refund', p_amount, v_balance,
     jsonb_build_object('source', 'add_confectioner_balance'));

  RETURN v_balance;
END;
$$;

CREATE OR REPLACE FUNCTION public.deduct_confectioner_balance(
  p_confectioner_id TEXT,
  p_amount INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_balance INTEGER;
  v_exists BOOLEAN;
BEGIN
  IF p_confectioner_id IS NULL OR btrim(p_confectioner_id) = ''
     OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'invalid balance debit arguments';
  END IF;

  UPDATE public.confectioners
     SET balance = COALESCE(balance, 0) - p_amount
   WHERE id = p_confectioner_id
     AND COALESCE(balance, 0) >= p_amount
  RETURNING balance INTO v_balance;

  IF v_balance IS NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.confectioners WHERE id = p_confectioner_id
    ) INTO v_exists;

    IF NOT v_exists THEN
      RAISE EXCEPTION 'confectioner not found: %', p_confectioner_id;
    END IF;
    RAISE EXCEPTION 'insufficient balance for confectioner %', p_confectioner_id;
  END IF;

  INSERT INTO public.confectioner_transactions
    (id, "confectionerId", type, amount, "balanceAfter", metadata)
  VALUES
    ('txn_' || replace(gen_random_uuid()::text, '-', ''),
     p_confectioner_id, 'payout_reserve', -p_amount, v_balance,
     jsonb_build_object('source', 'deduct_confectioner_balance'));

  RETURN v_balance;
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_confectioner_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'confectioner_transactions is append-only';
END;
$$;

DROP TRIGGER IF EXISTS confectioner_transactions_append_only
  ON public.confectioner_transactions;
CREATE TRIGGER confectioner_transactions_append_only
  BEFORE UPDATE OR DELETE ON public.confectioner_transactions
  FOR EACH ROW EXECUTE FUNCTION public.reject_confectioner_ledger_mutation();

REVOKE ALL ON FUNCTION public.add_confectioner_balance(TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.deduct_confectioner_balance(TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reject_confectioner_ledger_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.add_confectioner_balance(TEXT, INTEGER)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.deduct_confectioner_balance(TEXT, INTEGER)
  TO service_role;

REVOKE UPDATE, DELETE ON public.confectioner_transactions
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.confectioner_transactions TO service_role;

COMMIT;
