-- Durable, append-only execution history for cron and n8n automation.
-- The application writes through the service role; browser roles never access this table.
CREATE TABLE IF NOT EXISTS public.cron_run_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow text NOT NULL CHECK (char_length(btrim(workflow)) BETWEEN 1 AND 100),
  status text NOT NULL CHECK (status IN ('success', 'failed', 'running')),
  created_at timestamptz NOT NULL DEFAULT now(),
  duration numeric(14, 3) CHECK (duration IS NULL OR duration >= 0),
  sent integer CHECK (sent IS NULL OR sent >= 0),
  notified integer CHECK (notified IS NULL OR notified >= 0),
  total_points integer CHECK (total_points IS NULL OR total_points >= 0),
  error_message text CHECK (error_message IS NULL OR char_length(error_message) <= 1000)
);

CREATE INDEX IF NOT EXISTS cron_run_logs_created_at_idx
  ON public.cron_run_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS cron_run_logs_workflow_created_at_idx
  ON public.cron_run_logs (workflow, created_at DESC);
CREATE INDEX IF NOT EXISTS cron_run_logs_failed_created_at_idx
  ON public.cron_run_logs (created_at DESC)
  WHERE status = 'failed';

ALTER TABLE public.cron_run_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cron_run_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.cron_run_logs TO service_role;
