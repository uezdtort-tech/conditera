-- Bind every authenticated PostgREST/Storage/Realtime request to the
-- server-registered GoTrue session. Direct GoTrue token issuance must not
-- bypass Conditera's one-active-device policy.

CREATE OR REPLACE FUNCTION public.is_current_user_session_active()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_user_id UUID;
  v_session_id UUID;
  v_session_claim TEXT;
BEGIN
  v_user_id := auth.uid();
  v_session_claim := auth.jwt() ->> 'session_id';

  IF v_user_id IS NULL
     OR v_session_claim IS NULL
     OR v_session_claim !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RETURN FALSE;
  END IF;

  v_session_id := v_session_claim::UUID;

  RETURN EXISTS (
    SELECT 1
    FROM public.user_sessions session_record
    WHERE session_record.id = v_session_id
      AND session_record.user_id = v_user_id
      AND session_record.revoked_at IS NULL
      AND session_record.expires_at > now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.is_current_user_session_active() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_current_user_session_active() TO authenticated, service_role;

DO $$
DECLARE
  target_table RECORD;
BEGIN
  FOR target_table IN
    SELECT schemaname, tablename
    FROM pg_tables
    WHERE schemaname IN ('public', 'storage', 'realtime')
      AND rowsecurity = TRUE
  LOOP
    EXECUTE format(
      'DROP POLICY IF EXISTS active_session_guard ON %I.%I',
      target_table.schemaname,
      target_table.tablename
    );

    EXECUTE format(
      'CREATE POLICY active_session_guard ON %I.%I AS RESTRICTIVE
       FOR ALL TO authenticated
       USING (public.is_current_user_session_active())
       WITH CHECK (public.is_current_user_session_active())',
      target_table.schemaname,
      target_table.tablename
    );
  END LOOP;
END;
$$;

COMMENT ON FUNCTION public.is_current_user_session_active() IS
  'True only when auth.uid() and JWT session_id match a non-revoked, unexpired Conditera user_sessions row.';
