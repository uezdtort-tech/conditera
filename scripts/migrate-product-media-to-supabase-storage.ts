import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getPool } from "@/lib/postgrest/pool";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { absMediaPath } from "@/lib/product-media/storage";
import { PRODUCT_MEDIA_BUCKET } from "@/lib/product-media/supabase-storage";

type MediaRow = { id: string; storage_path: string; mime_type: string; file_size: number };

const apply = process.argv.includes("--apply");
const pool = getPool();
let copied = 0;
let alreadyPresent = 0;
let failed = 0;

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

try {
  const { rows } = await pool.query<MediaRow>(
    `SELECT id, storage_path, mime_type, file_size
       FROM public.product_media
      ORDER BY uploaded_at, id`
  );
  console.log(`Product media objects: ${rows.length}; mode: ${apply ? "COPY + VERIFY" : "DRY RUN"}`);

  for (const row of rows) {
    try {
      const remote = await supabaseAdmin.storage.from(PRODUCT_MEDIA_BUCKET).download(row.storage_path);
      if (!remote.error && remote.data) {
        alreadyPresent += 1;
        console.log(`EXISTS ${row.id} ${row.storage_path}`);
        continue;
      }

      const localPath = absMediaPath(row.storage_path);
      const localBytes = await readFile(localPath);
      if (localBytes.length !== Number(row.file_size)) {
        throw new Error(`local size mismatch: db=${row.file_size}, file=${localBytes.length}`);
      }

      if (!apply) {
        console.log(`WOULD COPY ${row.id} ${row.storage_path} (${localBytes.length} bytes)`);
        continue;
      }

      const uploaded = await supabaseAdmin.storage.from(PRODUCT_MEDIA_BUCKET).upload(
        row.storage_path,
        localBytes,
        { contentType: row.mime_type, cacheControl: "3600", upsert: false }
      );
      if (uploaded.error) throw new Error(`upload failed: ${uploaded.error.message}`);

      const readBack = await supabaseAdmin.storage.from(PRODUCT_MEDIA_BUCKET).download(row.storage_path);
      if (readBack.error || !readBack.data) {
        throw new Error(`read-back failed: ${readBack.error?.message ?? "empty object"}`);
      }
      const remoteBytes = Buffer.from(await readBack.data.arrayBuffer());
      if (sha256(localBytes) !== sha256(remoteBytes)) {
        throw new Error("SHA-256 read-back mismatch");
      }

      copied += 1;
      console.log(`COPIED + VERIFIED ${row.id} ${row.storage_path}`);
    } catch (error) {
      failed += 1;
      console.error(`FAILED ${row.id} ${row.storage_path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(JSON.stringify({ total: rows.length, copied, alreadyPresent, failed, dryRun: !apply }, null, 2));
  if (failed > 0) process.exitCode = 1;
} finally {
  await pool.end();
}
