-- The uploads registry contains private metadata. File URLs remain public
-- only where the underlying Storage/object policy says so; the registry itself
-- is accessed by the authenticated upload API with service_role.
DROP POLICY IF EXISTS "uploads_read_all" ON public.uploads;

DROP POLICY IF EXISTS "uploads_insert_auth" ON public.uploads;
CREATE POLICY uploads_insert_owner_or_admin ON public.uploads
  FOR INSERT TO authenticated
  WITH CHECK (
    uploaded_by = auth.uid()::text
    OR public.is_admin(auth.uid())
  );

DROP POLICY IF EXISTS "uploads_delete_owner" ON public.uploads;
CREATE POLICY uploads_delete_owner_or_admin ON public.uploads
  FOR DELETE TO authenticated
  USING (
    uploaded_by = auth.uid()::text
    OR public.is_admin(auth.uid())
  );

CREATE POLICY uploads_select_owner_or_admin ON public.uploads
  FOR SELECT TO authenticated
  USING (
    uploaded_by = auth.uid()::text
    OR public.is_admin(auth.uid())
  );

-- Current application consumers use the server upload API; do not expose this
-- registry directly to anon/authenticated even if a future blanket GRANT appears.
REVOKE ALL ON TABLE public.uploads FROM anon, authenticated;
GRANT ALL ON TABLE public.uploads TO service_role;
