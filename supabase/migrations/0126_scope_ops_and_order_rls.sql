-- Replace the broad authenticated SELECT policies introduced by 0053/0054.
-- Server-side service_role access is unchanged; browser access is limited to the
-- owning confectioner, the customer/confectioner on the order, or an administrator.

-- Define the SECURITY DEFINER predicate before policies reference it. This
-- mirrors the post-migration local fixup but must exist during ordered migrations.
CREATE OR REPLACE FUNCTION public.app_is_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $app_is_admin$
  SELECT EXISTS (
    SELECT 1 FROM public.user_roles ur
    WHERE ur.user_id = auth.uid()
      AND ur.role IN ('ADMIN', 'SUPER_ADMIN')
      AND ur.is_active = TRUE
  );
$app_is_admin$;
REVOKE ALL ON FUNCTION public.app_is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_is_admin() TO authenticated, service_role;

DROP POLICY IF EXISTS domain_events_select ON public.domain_events;
CREATE POLICY domain_events_select ON public.domain_events
  FOR SELECT TO authenticated
  USING (public.app_is_admin());

DROP POLICY IF EXISTS ops_tasks_select ON public.ops_tasks;
CREATE POLICY ops_tasks_select ON public.ops_tasks
  FOR SELECT TO authenticated
  USING (
    public.app_is_admin()
    OR assignee_id = auth.uid()
  );

DROP POLICY IF EXISTS purchase_drafts_select ON public.purchase_drafts;
CREATE POLICY purchase_drafts_select ON public.purchase_drafts
  FOR SELECT TO authenticated
  USING (
    owner_id = auth.uid()
    OR public.app_is_admin()
  );

DROP POLICY IF EXISTS purchase_draft_items_select ON public.purchase_draft_items;
CREATE POLICY purchase_draft_items_select ON public.purchase_draft_items
  FOR SELECT TO authenticated
  USING (
    public.app_is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.purchase_drafts draft
      WHERE draft.id = purchase_draft_items.draft_id
        AND draft.owner_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS recipe_ingredients_select ON public.recipe_ingredients;
CREATE POLICY recipe_ingredients_select ON public.recipe_ingredients
  FOR SELECT TO authenticated
  USING (
    public.app_is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.recipes recipe
      WHERE recipe.id = recipe_ingredients.recipe_id
        AND (recipe.status = 'published' OR recipe.author_id = auth.uid())
    )
  );

DROP POLICY IF EXISTS confectioner_capacity_select ON public.confectioner_capacity;
CREATE POLICY confectioner_capacity_select ON public.confectioner_capacity
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR public.app_is_admin()
  );

DROP POLICY IF EXISTS capacity_reservations_select ON public.capacity_reservations;
CREATE POLICY capacity_reservations_select ON public.capacity_reservations
  FOR SELECT TO authenticated
  USING (
    public.app_is_admin()
    OR confectioner_id = auth.uid()
    OR EXISTS (
      SELECT 1
      FROM public.orders customer_order
      WHERE customer_order.id = capacity_reservations.order_id
        AND customer_order.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS order_production_select ON public.order_production;
CREATE POLICY order_production_select ON public.order_production
  FOR SELECT TO authenticated
  USING (
    public.app_is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.orders customer_order
      WHERE customer_order.id = order_production.order_id
        AND (
          customer_order.user_id = auth.uid()
          OR customer_order.confectioner_id = auth.uid()
        )
    )
  );

DROP POLICY IF EXISTS order_production_checklist_select ON public.order_production_checklist;
CREATE POLICY order_production_checklist_select ON public.order_production_checklist
  FOR SELECT TO authenticated
  USING (
    public.app_is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.orders customer_order
      WHERE customer_order.id = order_production_checklist.order_id
        AND (
          customer_order.user_id = auth.uid()
          OR customer_order.confectioner_id = auth.uid()
        )
    )
  );

DROP POLICY IF EXISTS order_media_select ON public.order_media;
CREATE POLICY order_media_select ON public.order_media
  FOR SELECT TO authenticated
  USING (
    public.app_is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.orders customer_order
      WHERE customer_order.id = order_media.order_id
        AND (
          customer_order.user_id = auth.uid()
          OR customer_order.confectioner_id = auth.uid()
        )
    )
  );

COMMENT ON POLICY order_media_select ON public.order_media IS
  'Only the customer, assigned confectioner, or administrator can read order media metadata.';
COMMENT ON POLICY order_production_select ON public.order_production IS
  'Only the customer, assigned confectioner, or administrator can read production metadata.';
COMMENT ON POLICY order_production_checklist_select ON public.order_production_checklist IS
  'Only the customer, assigned confectioner, or administrator can read production checklist rows.';

NOTIFY pgrst, 'reload schema';
