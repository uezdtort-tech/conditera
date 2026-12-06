import { supabaseAdmin } from "@/lib/supabase/admin";
import { isLocalSupabaseShimAllowed } from "@/lib/supabase/local-shim";

export const PRODUCT_MEDIA_BUCKET = "product_media";

function assertProductMediaPath(storagePath: string): void {
  const valid =
    typeof storagePath === "string" &&
    /^products\/[0-9a-f-]{36}\/(pending|published)\/(photos|videos)\/[0-9]{2}_[0-9a-f-]{36}\.(jpg|jpeg|png|webp|mp4|webm)$/i.test(storagePath);
  if (!valid || storagePath.includes("..")) {
    throw new Error("Invalid product media storage path");
  }
}

export async function uploadProductMediaObject(
  storagePath: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  assertProductMediaPath(storagePath);
  const { error } = await supabaseAdmin.storage
    .from(PRODUCT_MEDIA_BUCKET)
    .upload(storagePath, body, {
      contentType,
      cacheControl: "3600",
      upsert: false,
    });
  if (error) throw new Error(`Supabase Storage upload failed: ${error.message}`);
}

export async function moveProductMediaObject(
  fromPath: string,
  toPath: string,
): Promise<void> {
  assertProductMediaPath(fromPath);
  assertProductMediaPath(toPath);
  const { error } = await supabaseAdmin.storage
    .from(PRODUCT_MEDIA_BUCKET)
    .move(fromPath, toPath);
  if (error) throw new Error(`Supabase Storage move failed: ${error.message}`);
}

export async function removeProductMediaObject(storagePath: string): Promise<boolean> {
  assertProductMediaPath(storagePath);
  const { error } = await supabaseAdmin.storage
    .from(PRODUCT_MEDIA_BUCKET)
    .remove([storagePath]);
  if (error) {
    console.warn("[product-media/storage] Supabase object removal failed:", error.message);
    return false;
  }
  return true;
}

export async function createProductMediaAccessUrl(
  storagePath: string,
  expiresInSeconds = 60,
): Promise<string> {
  assertProductMediaPath(storagePath);
  const bucket = supabaseAdmin.storage.from(PRODUCT_MEDIA_BUCKET);

  // Local/CI compatibility shim has no signed-URL endpoint. It is explicitly
  // disabled in production, so a public shim URL is safe only in that isolated
  // environment. Real production always uses a short-lived private signed URL.
  if (isLocalSupabaseShimAllowed()) {
    const { data } = bucket.getPublicUrl(storagePath);
    if (!data?.publicUrl) throw new Error("Local Storage shim returned an empty URL");
    return data.publicUrl;
  }

  const { data, error } = await bucket.createSignedUrl(storagePath, expiresInSeconds);
  if (error || !data?.signedUrl) {
    throw new Error(`Supabase Storage signed URL failed: ${error?.message ?? "empty URL"}`);
  }
  return data.signedUrl;
}
