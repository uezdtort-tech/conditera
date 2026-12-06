-- 0156_notification_delivery_queue.sql
-- Notifications are persisted first, then delivered by an authenticated worker.
-- Queue rows are created in the same transaction as notification inserts.

CREATE TABLE IF NOT EXISTS public.notification_delivery_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid NOT NULL UNIQUE REFERENCES public.notifications(id) ON DELETE CASCADE,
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

CREATE INDEX IF NOT EXISTS notification_delivery_ready_idx
  ON public.notification_delivery_queue (available_at, created_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS notification_delivery_processing_idx
  ON public.notification_delivery_queue (locked_at)
  WHERE status = 'processing';

ALTER TABLE public.notification_delivery_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.notification_delivery_queue FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.notification_delivery_queue TO service_role;

CREATE OR REPLACE FUNCTION private.enqueue_notification_delivery()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE v_scheduled timestamptz;
BEGIN
  IF NEW.status <> 'queued' THEN RETURN NEW; END IF;
  BEGIN
    v_scheduled := NULLIF(NEW.metadata->>'scheduled_for','')::timestamptz;
  EXCEPTION WHEN OTHERS THEN
    v_scheduled := NULL;
  END;
  INSERT INTO public.notification_delivery_queue (notification_id, available_at)
  VALUES (NEW.id, COALESCE(v_scheduled, now()))
  ON CONFLICT (notification_id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS notifications_enqueue_delivery ON public.notifications;
CREATE TRIGGER notifications_enqueue_delivery
  AFTER INSERT ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION private.enqueue_notification_delivery();

CREATE OR REPLACE FUNCTION private.claim_notification_deliveries(p_worker text, p_limit integer DEFAULT 50)
RETURNS SETOF public.notification_delivery_queue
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
    SELECT id FROM public.notification_delivery_queue
    WHERE (status = 'pending' AND available_at <= now())
       OR (status = 'processing' AND locked_at < now() - interval '5 minutes')
    ORDER BY created_at
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.notification_delivery_queue q
  SET status = 'processing', attempts = q.attempts + 1,
      locked_at = now(), locked_by = p_worker
  FROM candidates c WHERE q.id = c.id
  RETURNING q.*;
END;
$$;

CREATE OR REPLACE FUNCTION private.finish_notification_delivery(
  p_queue_id uuid, p_worker text, p_success boolean, p_error text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v public.notification_delivery_queue;
BEGIN
  SELECT * INTO v FROM public.notification_delivery_queue
  WHERE id = p_queue_id AND status = 'processing' AND locked_by = p_worker
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF p_success THEN
    UPDATE public.notification_delivery_queue
    SET status = 'delivered', delivered_at = now(), locked_at = NULL,
        locked_by = NULL, last_error = NULL
    WHERE id = p_queue_id;
  ELSIF v.attempts >= 8 THEN
    UPDATE public.notification_delivery_queue
    SET status = 'dead', locked_at = NULL, locked_by = NULL,
        last_error = left(COALESCE(p_error, 'delivery failed'), 2000)
    WHERE id = p_queue_id;
  ELSE
    UPDATE public.notification_delivery_queue
    SET status = 'pending', locked_at = NULL, locked_by = NULL,
        available_at = now() + make_interval(secs => LEAST(3600, (30 * power(2, LEAST(v.attempts - 1, 7)))::integer)),
        last_error = left(COALESCE(p_error, 'delivery failed'), 2000)
    WHERE id = p_queue_id;
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION private.enqueue_notification_delivery() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.claim_notification_deliveries(text,integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.finish_notification_delivery(uuid,text,boolean,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.claim_notification_deliveries(text,integer) TO service_role;
GRANT EXECUTE ON FUNCTION private.finish_notification_delivery(uuid,text,boolean,text) TO service_role;
