-- 0157_independent_automation_delivery_queue.sql
-- Internal business effects complete independently from n8n availability.
CREATE TABLE IF NOT EXISTS public.automation_event_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL UNIQUE REFERENCES public.domain_event_outbox(id) ON DELETE RESTRICT,
  event_type text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','delivered','dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  CHECK (
    (status = 'processing' AND locked_at IS NOT NULL AND locked_by IS NOT NULL)
    OR (status <> 'processing' AND locked_at IS NULL AND locked_by IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS automation_event_deliveries_ready_idx
  ON public.automation_event_deliveries (available_at, created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS automation_event_deliveries_lease_idx
  ON public.automation_event_deliveries (locked_at) WHERE status = 'processing';
ALTER TABLE public.automation_event_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.automation_event_deliveries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.automation_event_deliveries TO service_role;

CREATE OR REPLACE FUNCTION private.enqueue_automation_delivery(p_event_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO public.automation_event_deliveries
    (event_id,event_type,idempotency_key,aggregate_type,aggregate_id,payload)
  SELECT id,event_type,idempotency_key,aggregate_type,aggregate_id,payload
  FROM public.domain_event_outbox
  WHERE id = p_event_id
  ON CONFLICT (event_id) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT id INTO v_id FROM public.automation_event_deliveries WHERE event_id=p_event_id;
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION private.claim_automation_deliveries(p_worker text, p_limit integer DEFAULT 50)
RETURNS SETOF public.automation_event_deliveries
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_worker IS NULL OR length(btrim(p_worker))=0 OR length(p_worker)>120 THEN
    RAISE EXCEPTION 'invalid worker id';
  END IF;
  RETURN QUERY
  WITH candidates AS (
    SELECT id FROM public.automation_event_deliveries
    WHERE (status='pending' AND available_at<=now())
       OR (status='processing' AND locked_at<now()-interval '5 minutes')
    ORDER BY created_at
    LIMIT GREATEST(1,LEAST(COALESCE(p_limit,50),200))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.automation_event_deliveries d
  SET status='processing',attempts=d.attempts+1,locked_at=now(),locked_by=p_worker
  FROM candidates c WHERE d.id=c.id
  RETURNING d.*;
END;
$$;

CREATE OR REPLACE FUNCTION private.finish_automation_delivery(
  p_delivery_id uuid,p_worker text,p_success boolean,p_error text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v public.automation_event_deliveries;
BEGIN
  SELECT * INTO v FROM public.automation_event_deliveries
  WHERE id=p_delivery_id AND status='processing' AND locked_by=p_worker FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_success THEN
    UPDATE public.automation_event_deliveries
    SET status='delivered',delivered_at=now(),locked_at=NULL,locked_by=NULL,last_error=NULL
    WHERE id=p_delivery_id;
  ELSIF v.attempts>=12 THEN
    UPDATE public.automation_event_deliveries
    SET status='dead',locked_at=NULL,locked_by=NULL,last_error=left(COALESCE(p_error,'delivery failed'),2000)
    WHERE id=p_delivery_id;
  ELSE
    UPDATE public.automation_event_deliveries
    SET status='pending',locked_at=NULL,locked_by=NULL,
      available_at=now()+make_interval(secs=>LEAST(900,(15*power(2,LEAST(v.attempts-1,6)))::integer)),
      last_error=left(COALESCE(p_error,'delivery failed'),2000)
    WHERE id=p_delivery_id;
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION private.enqueue_automation_delivery(uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION private.claim_automation_deliveries(text,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION private.finish_automation_delivery(uuid,text,boolean,text) FROM PUBLIC,anon,authenticated;
GRANT USAGE ON SCHEMA private TO service_role;
GRANT EXECUTE ON FUNCTION private.enqueue_automation_delivery(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION private.claim_automation_deliveries(text,integer) TO service_role;
GRANT EXECUTE ON FUNCTION private.finish_automation_delivery(uuid,text,boolean,text) TO service_role;
