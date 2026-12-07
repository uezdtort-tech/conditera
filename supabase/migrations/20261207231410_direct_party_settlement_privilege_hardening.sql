-- Restrict the service role to append-only access for direct settlement acknowledgements.
BEGIN;
REVOKE ALL ON TABLE public.order_settlement_events FROM service_role;
GRANT SELECT, INSERT ON TABLE public.order_settlement_events TO service_role;
COMMIT;
