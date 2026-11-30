-- 0125_fraud_log_ip_hash.sql
-- Keep IP-derived anti-abuse identifiers as salted hashes; do not persist raw IP
-- addresses in the anti-fraud event table.
ALTER TABLE public.fraud_log
  ADD COLUMN IF NOT EXISTS ip_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_fraud_log_ip_hash_event_created
  ON public.fraud_log (ip_hash, event_type, created_at DESC)
  WHERE ip_hash IS NOT NULL;

-- Only the trusted server-side service role writes fraud events. The application
-- uses the service-role client; public/anon/authenticated inserts are not needed.
DROP POLICY IF EXISTS "fraud_log_insert_system" ON public.fraud_log;
CREATE POLICY "fraud_log_insert_system" ON public.fraud_log
  FOR INSERT TO service_role
  WITH CHECK (true);

-- Existing raw IP values are deliberately not copied into ip_hash: without the
-- original IP_HASH_SALT they cannot be transformed safely and must not be exposed.
