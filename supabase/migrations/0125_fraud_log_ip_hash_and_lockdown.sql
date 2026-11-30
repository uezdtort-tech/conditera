-- Store rate-limit IP fingerprints without retaining raw client IP addresses.
-- The anti-fraud application code writes to this canonical table; do not create a parallel order_fraud_logs table.

ALTER TABLE public.fraud_log
  ADD COLUMN IF NOT EXISTS ip_hash TEXT;

COMMENT ON COLUMN public.fraud_log.ip_hash IS
  'SHA-256 of client IP with IP_HASH_SALT; raw IP is not stored by the application rate limiter.';

CREATE INDEX IF NOT EXISTS idx_fraud_log_ip_hash_event_created_at
  ON public.fraud_log (ip_hash, event_type, created_at DESC)
  WHERE ip_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fraud_log_user_event_created_at
  ON public.fraud_log (user_id, event_type, created_at DESC)
  WHERE user_id IS NOT NULL;

-- Only the trusted server-side service role may write security events.
-- The previous WITH CHECK (true) policy allowed arbitrary client-side event injection.
DROP POLICY IF EXISTS "fraud_log_insert_system" ON public.fraud_log;
DROP POLICY IF EXISTS "fraud_log_insert_service_role" ON public.fraud_log;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.fraud_log FROM anon, authenticated;
GRANT INSERT, SELECT, UPDATE, DELETE ON TABLE public.fraud_log TO service_role;

CREATE POLICY "fraud_log_insert_service_role" ON public.fraud_log
  FOR INSERT TO service_role
  WITH CHECK (true);
