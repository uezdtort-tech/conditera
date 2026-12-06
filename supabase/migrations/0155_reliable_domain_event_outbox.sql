-- 0155_reliable_domain_event_outbox.sql
-- Transactional domain-event outbox for orders, payments, refunds and inventory.
-- PostgreSQL remains the authority; n8n only consumes already-committed facts.

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.domain_event_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 120),
  aggregate_type text NOT NULL CHECK (char_length(aggregate_type) BETWEEN 1 AND 60),
  aggregate_id uuid NOT NULL,
  idempotency_key text NOT NULL UNIQUE CHECK (char_length(idempotency_key) BETWEEN 1 AND 240),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','delivered','dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  CONSTRAINT domain_event_outbox_lock_consistency CHECK (
    (status = 'processing' AND locked_at IS NOT NULL AND locked_by IS NOT NULL)
    OR (status <> 'processing' AND locked_at IS NULL AND locked_by IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS domain_event_outbox_ready_idx
  ON public.domain_event_outbox (available_at, created_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS domain_event_outbox_processing_idx
  ON public.domain_event_outbox (locked_at)
  WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS domain_event_outbox_aggregate_idx
  ON public.domain_event_outbox (aggregate_type, aggregate_id, created_at DESC);

ALTER TABLE public.domain_event_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.domain_event_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.domain_event_outbox TO service_role;

CREATE OR REPLACE FUNCTION private.enqueue_domain_event(
  p_event_type text,
  p_aggregate_type text,
  p_aggregate_id uuid,
  p_idempotency_key text,
  p_payload jsonb DEFAULT '{}'::jsonb
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO public.domain_event_outbox
    (event_type, aggregate_type, aggregate_id, idempotency_key, payload)
  VALUES
    (p_event_type, p_aggregate_type, p_aggregate_id, p_idempotency_key, COALESCE(p_payload, '{}'::jsonb))
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT id INTO v_id FROM public.domain_event_outbox WHERE idempotency_key = p_idempotency_key;
  END IF;
  RETURN v_id;
END;
$$;

-- Trigger adapter stores only a strict allowlist of business facts (never full rows/PII).
CREATE OR REPLACE FUNCTION private.capture_domain_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_row jsonb := to_jsonb(NEW);
  v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END;
  v_id uuid;
  v_event text;
  v_status text;
  v_order_id uuid;
  v_payload jsonb;
  v_key text;
BEGIN
  v_id := NULLIF(v_row->>'id','')::uuid;
  IF v_id IS NULL THEN RETURN NEW; END IF;

  v_order_id := COALESCE(NULLIF(v_row->>'order_id','')::uuid, v_id);
  v_status := COALESCE(v_row->>'status', v_row->>'payment_status', v_row->>'type', 'changed');

  v_payload := jsonb_strip_nulls(jsonb_build_object(
    'recordId', v_id,
    'orderId', NULLIF(v_row->>'order_id',''),
    'userId', COALESCE(NULLIF(v_row->>'user_id',''), NULLIF(v_row->>'customer_id','')),
    'status', v_status,
    'paymentStatus', v_row->>'payment_status',
    'amount', COALESCE(v_row->>'amount', v_row->>'total'),
    'itemId', v_row->>'item_id',
    'movementType', v_row->>'type',
    'quantity', v_row->>'quantity'
  ));

  IF TG_TABLE_NAME = 'orders' THEN
    IF TG_OP = 'INSERT' THEN
      v_event := 'order.created';
    ELSE
      IF v_row->>'status' IS DISTINCT FROM v_old->>'status' THEN
        v_key := 'orders:' || v_id::text || ':status:' ||
          COALESCE(v_old->>'status','') || ':' || COALESCE(v_row->>'status','') || ':' ||
          COALESCE(v_row->>'updated_at', clock_timestamp()::text);
        PERFORM private.enqueue_domain_event('order.status_changed', 'orders', v_order_id, v_key, v_payload);
      END IF;
      IF v_row->>'payment_status' IS DISTINCT FROM v_old->>'payment_status' THEN
        v_key := 'orders:' || v_id::text || ':payment_status:' ||
          COALESCE(v_old->>'payment_status','') || ':' || COALESCE(v_row->>'payment_status','') || ':' ||
          COALESCE(v_row->>'updated_at', clock_timestamp()::text);
        PERFORM private.enqueue_domain_event('order.payment_status_changed', 'orders', v_order_id, v_key, v_payload);
      END IF;
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'payments' THEN
    IF TG_OP = 'INSERT' THEN v_event := 'payment.created';
    ELSIF v_row->>'status' IS DISTINCT FROM v_old->>'status' THEN v_event := 'payment.status_changed';
    ELSE RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'refunds' THEN
    IF TG_OP = 'INSERT' THEN v_event := 'refund.created';
    ELSIF v_row->>'status' IS DISTINCT FROM v_old->>'status' THEN v_event := 'refund.status_changed';
    ELSE RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'inventory_movements' THEN
    IF TG_OP <> 'INSERT' THEN RETURN NEW; END IF;
    v_event := 'inventory.movement_recorded';
  ELSE
    RETURN NEW;
  END IF;

  v_key := TG_TABLE_NAME || ':' || v_id::text || ':' || TG_OP || ':' ||
    COALESCE(v_old->>'status', v_old->>'payment_status', 'new') || ':' ||
    COALESCE(v_row->>'status', v_row->>'payment_status', v_status) || ':' ||
    COALESCE(v_row->>'updated_at',
      CASE WHEN TG_OP = 'INSERT' THEN v_row->>'created_at' END,
      clock_timestamp()::text);
  PERFORM private.enqueue_domain_event(v_event, TG_TABLE_NAME, v_order_id, v_key, v_payload);
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.orders') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS orders_domain_event_outbox ON public.orders;
    CREATE TRIGGER orders_domain_event_outbox
      AFTER INSERT OR UPDATE OF status, payment_status ON public.orders
      FOR EACH ROW EXECUTE FUNCTION private.capture_domain_event();
  END IF;
  IF to_regclass('public.payments') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS payments_domain_event_outbox ON public.payments;
    CREATE TRIGGER payments_domain_event_outbox
      AFTER INSERT OR UPDATE OF status ON public.payments
      FOR EACH ROW EXECUTE FUNCTION private.capture_domain_event();
  END IF;
  IF to_regclass('public.refunds') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS refunds_domain_event_outbox ON public.refunds;
    CREATE TRIGGER refunds_domain_event_outbox
      AFTER INSERT OR UPDATE OF status ON public.refunds
      FOR EACH ROW EXECUTE FUNCTION private.capture_domain_event();
  END IF;
  IF to_regclass('public.inventory_movements') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS inventory_movements_domain_event_outbox ON public.inventory_movements;
    CREATE TRIGGER inventory_movements_domain_event_outbox
      AFTER INSERT ON public.inventory_movements
      FOR EACH ROW EXECUTE FUNCTION private.capture_domain_event();
  END IF;
END $$;

-- Atomic lease: concurrent workers never claim the same event.
CREATE OR REPLACE FUNCTION private.claim_domain_events(p_worker text, p_limit integer DEFAULT 50)
RETURNS SETOF public.domain_event_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_worker IS NULL OR length(btrim(p_worker)) = 0 OR length(p_worker) > 120 THEN
    RAISE EXCEPTION 'invalid worker id';
  END IF;
  RETURN QUERY
  WITH candidates AS (
    SELECT id FROM public.domain_event_outbox
    WHERE (status = 'pending' AND available_at <= now())
       OR (status = 'processing' AND locked_at < now() - interval '5 minutes')
    ORDER BY created_at
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.domain_event_outbox e
  SET status = 'processing', attempts = e.attempts + 1,
      locked_at = now(), locked_by = p_worker
  FROM candidates c WHERE e.id = c.id
  RETURNING e.*;
END;
$$;

CREATE OR REPLACE FUNCTION private.finish_domain_event(
  p_event_id uuid, p_worker text, p_success boolean, p_error text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v public.domain_event_outbox;
BEGIN
  SELECT * INTO v FROM public.domain_event_outbox
  WHERE id = p_event_id AND status = 'processing' AND locked_by = p_worker
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF p_success THEN
    UPDATE public.domain_event_outbox
    SET status = 'delivered', delivered_at = now(), locked_at = NULL,
        locked_by = NULL, last_error = NULL
    WHERE id = p_event_id;
  ELSIF v.attempts >= 12 THEN
    UPDATE public.domain_event_outbox
    SET status = 'dead', locked_at = NULL, locked_by = NULL,
        last_error = left(COALESCE(p_error, 'delivery failed'), 2000)
    WHERE id = p_event_id;
  ELSE
    UPDATE public.domain_event_outbox
    SET status = 'pending', locked_at = NULL, locked_by = NULL,
        available_at = now() + make_interval(secs => LEAST(900, (15 * power(2, LEAST(v.attempts - 1, 6)))::integer)),
        last_error = left(COALESCE(p_error, 'delivery failed'), 2000)
    WHERE id = p_event_id;
  END IF;
  RETURN true;
END;
$$;

GRANT USAGE ON SCHEMA private TO service_role;
REVOKE ALL ON FUNCTION private.capture_domain_event() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.enqueue_domain_event(text,text,uuid,text,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.claim_domain_events(text,integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.finish_domain_event(uuid,text,boolean,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.claim_domain_events(text,integer) TO service_role;
GRANT EXECUTE ON FUNCTION private.finish_domain_event(uuid,text,boolean,text) TO service_role;
