-- Public recipe feedback remains visible on published recipes, but acceptance
-- records attached to drafts/private recipes are visible only to the author,
-- the person who submitted the acceptance, and administrators.
DROP POLICY IF EXISTS "acceptances_select_public" ON public.recipe_acceptances;

CREATE POLICY acceptances_select_published_or_participant
  ON public.recipe_acceptances
  FOR SELECT
  USING (
    user_id = auth.uid()
    OR public.is_admin(auth.uid())
    OR EXISTS (
      SELECT 1
      FROM public.recipes recipe
      WHERE recipe.id = recipe_acceptances.recipe_id
        AND (
          recipe.author_id = auth.uid()
          OR recipe.status = 'published'
        )
    )
  );

COMMENT ON POLICY acceptances_select_published_or_participant
  ON public.recipe_acceptances IS
  'Public can read feedback only for published recipes; submitter, recipe author and admins can read their own/private feedback.';
