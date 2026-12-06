-- 0122_restrict_direct_escrow_trigger_execution
-- A trigger function must not be callable as an exposed RPC by client roles.
REVOKE ALL ON FUNCTION public.release_escrow_after_delivery() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_escrow_after_delivery() TO service_role;
COMMENT ON FUNCTION public.release_escrow_after_delivery() IS
  'Trigger-only escrow scheduling hook. Direct RPC execution is restricted to service_role; trigger execution remains attached to order status changes.';
