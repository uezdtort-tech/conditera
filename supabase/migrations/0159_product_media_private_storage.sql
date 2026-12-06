-- 0159_product_media_private_storage.sql
-- New product-card photos/videos live in Supabase Storage, never container disk.
-- Objects are private; the authenticated media API issues short-lived signed URLs.
BEGIN;

INSERT INTO storage.buckets (id, name, public, allowed_mime_types, created_at, updated_at)
VALUES (
  'product_media',
  'product_media',
  FALSE,
  ARRAY['image/jpeg','image/png','image/webp','video/mp4','video/webm'],
  NOW(),
  NOW()
)
ON CONFLICT (id) DO UPDATE
  SET public = FALSE,
      allowed_mime_types = EXCLUDED.allowed_mime_types,
      updated_at = NOW();

COMMENT ON TABLE public.product_media IS
  'Product card photos/videos; storage_path points to private Supabase Storage bucket product_media.';

COMMIT;
