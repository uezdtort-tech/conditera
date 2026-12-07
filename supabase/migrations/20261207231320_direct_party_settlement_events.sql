-- Direct settlement acknowledgements between marketplace users.
-- Conditera records statements made by the parties; it never creates, receives,
-- routes, holds, verifies or refunds money.
BEGIN;

CREATE TABLE IF NOT EXISTS public.order_settlement_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL CHECK (event_type IN ('buyer_sent', 'seller_received')),
  actor_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('CUSTOMER', 'CONFECTIONER')),
  amount_rub NUMERIC(12,2) NOT NULL CHECK (amount_rub >= 0),
  currency TEXT NOT NULL DEFAULT 'RUB' CHECK (currency = 'RUB'),
  method TEXT NOT NULL DEFAULT 'sbp_direct' CHECK (method = 'sbp_direct'),
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_order_settlement_event_type UNIQUE (order_id, event_type),
  CONSTRAINT uq_order_settlement_event_idempotency UNIQUE (order_id, event_type, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_order_settlement_events_order_created
  ON public.order_settlement_events(order_id, created_at);

ALTER TABLE public.order_settlement_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.order_settlement_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.order_settlement_events TO service_role;

CREATE OR REPLACE FUNCTION public.reject_order_settlement_event_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'order_settlement_events is append-only; % is forbidden', TG_OP
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS order_settlement_events_immutable ON public.order_settlement_events;
CREATE TRIGGER order_settlement_events_immutable
  BEFORE UPDATE OR DELETE ON public.order_settlement_events
  FOR EACH ROW EXECUTE FUNCTION public.reject_order_settlement_event_mutation();

DROP TRIGGER IF EXISTS order_settlement_events_no_truncate ON public.order_settlement_events;
CREATE TRIGGER order_settlement_events_no_truncate
  BEFORE TRUNCATE ON public.order_settlement_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_order_settlement_event_mutation();

COMMENT ON TABLE public.order_settlement_events IS
  'Append-only statements by buyer and confectioner about direct settlement outside Conditera. Not bank-verified payment data.';
COMMENT ON COLUMN public.order_settlement_events.amount_rub IS
  'Server-snapshotted order total in RUB; never supplied by the client and not a payment transaction amount.';

COMMIT;
