-- service_bookings was created without RLS in 0040 while authenticated
-- received direct INSERT/UPDATE/DELETE grants. All current application access
-- already goes through /api/services/bookings using getUserFromRequest +
-- service_role, so direct browser table access is unnecessary and unsafe.
ALTER TABLE public.service_bookings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS active_session_guard ON public.service_bookings;
CREATE POLICY active_session_guard ON public.service_bookings AS RESTRICTIVE
  FOR ALL TO authenticated
  USING (public.is_current_user_session_active())
  WITH CHECK (public.is_current_user_session_active());

REVOKE ALL ON TABLE public.service_bookings FROM anon, authenticated;
GRANT ALL ON TABLE public.service_bookings TO service_role;

COMMENT ON TABLE public.service_bookings IS
  'Service bookings are accessed only through authenticated server API routes; direct anon/authenticated table privileges are revoked.';
