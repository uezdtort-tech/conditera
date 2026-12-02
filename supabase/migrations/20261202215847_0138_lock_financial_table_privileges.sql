-- 0138_lock_financial_table_privileges.sql
-- The new financial tables inherit permissive default privileges in this
-- project. Explicitly remove client access and keep only server-side grants.

BEGIN;

ALTER TABLE public.confectioners ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.confectioner_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payouts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.confectioners
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.confectioners TO service_role;

REVOKE ALL ON TABLE public.confectioner_transactions
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.confectioner_transactions TO service_role;

REVOKE ALL ON TABLE public.payouts
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.payouts TO service_role;

REVOKE ALL ON FUNCTION public.reject_confectioner_ledger_mutation()
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.confectioners IS
  'Закрытый серверный финансовый профиль кондитера; публичные карточки выдаются отдельным безопасным API без полей баланса.';
COMMENT ON TABLE public.confectioner_transactions IS
  'Append-only журнал финансовых движений; доступ только service_role, UPDATE/DELETE/TRUNCATE запрещены.';
COMMENT ON TABLE public.payouts IS
  'Закрытый legacy-контур выплат; доступ только service_role.';

COMMIT;
