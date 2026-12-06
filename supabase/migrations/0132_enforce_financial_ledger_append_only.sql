-- financial_ledger is an append-only accounting journal. Corrections must be
-- represented by compensating entries; application code only inserts/selects.
CREATE OR REPLACE FUNCTION public.reject_financial_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION
    'financial_ledger is append-only; record a compensating entry instead of %',
    TG_OP
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS financial_ledger_immutable ON public.financial_ledger;
CREATE TRIGGER financial_ledger_immutable
  BEFORE UPDATE OR DELETE ON public.financial_ledger
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_financial_ledger_mutation();

REVOKE UPDATE, DELETE, TRUNCATE
  ON TABLE public.financial_ledger
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT
  ON TABLE public.financial_ledger
  TO service_role;

COMMENT ON FUNCTION public.reject_financial_ledger_mutation() IS
  'Prevents UPDATE/DELETE of financial ledger entries. Use compensating entries for corrections.';
