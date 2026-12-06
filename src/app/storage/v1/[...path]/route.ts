/**
 * /storage/v1/[...path] — минимальный Storage-шим (локальное файловое хранилище).
 *
 * Покрывает фактическое использование supabase-js storage в проекте:
 *   • upload(path, file, {contentType})      → PUT/POST /storage/v1/object/{bucket}/{path}
 *     принимает как raw binary, так и multipart/form-data от supabase-js (Node File).
 *   • getPublicUrl(path)                     → GET /storage/v1/object/public/{bucket}/{path}
 *   • remove(paths)                          → DELETE /storage/v1/object/{bucket}/{path}
 * Файлы лежат в <project>/upload/storage/{bucket}/{path}; метаданные — в
 * storage.objects (stub из supabase/compat/0000_supabase_compat.sql).
 */

import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import { getPool } from "@/lib/postgrest/pool";
import { resolveClaims } from "@/lib/postgrest/jwt";
import { isLocalSupabaseShimAllowed } from "@/lib/supabase/local-shim";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UPLOAD_ROOT = path.join(process.cwd(), "upload", "storage");

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

type Ctx = { params: Promise<{ path?: string[] }> };

/** Безопасный путь: без '..' и абсолютных сегментов. */
function safeJoin(parts: string[]): string {
  const clean = parts.filter((p) => p && p !== "." && p !== ".." && !p.includes("/") && !p.includes("\\"));
  if (clean.length !== parts.length) throw new Error("unsafe path");
  return path.join(...clean);
}

async function objectRow(bucket: string, objectPath: string, size: number, mime: string): Promise<void> {
  try {
    const pool = getPool();
    await pool.query(
      `INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ($1, $2, $3::jsonb)`,
      [bucket, objectPath, JSON.stringify({ size, mimetype: mime })]
    );
  } catch {
    // метаданные некритичны — не валим upload
  }
}

async function handle(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  // Production Storage API is routed by Caddy to the real single-container
  // Supabase runtime at /api/storage/v1. This local filesystem shim must not
  // be reachable at /storage/v1 in production: it does not implement the full
  // Supabase Storage RLS/signing contract and would otherwise be a policy bypass.
  if (!isLocalSupabaseShimAllowed()) {
    return NextResponse.json(
      { code: "NOT_FOUND", message: "Storage endpoint not found" },
      { status: 404 }
    );
  }

  const { path: rawPath } = await ctx.params;
  const segments = (rawPath ?? []).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });

  try {
    // /storage/v1/object/public/{bucket}/{path...} | /storage/v1/object/{bucket}/{path...}
    if (segments[0]?.toLowerCase() !== "object") {
      return NextResponse.json({ code: "NOT_IMPLEMENTED", message: `Unsupported storage path: /${segments.join("/")}` }, { status: 501 });
    }
    const rest = segments.slice(1);
    const isPublicRead = rest[0]?.toLowerCase() === "public";
    const bucketAndPath = isPublicRead ? rest.slice(1) : rest;

    // supabase-js Storage v2 remove() sends DELETE /object/{bucket}
    // with JSON body { prefixes: ["path/to/object", ...] }, not a path suffix.
    // Keep the path-suffix variant below for existing direct shim callers.
    if (req.method === "DELETE" && bucketAndPath.length === 1) {
      const claims = await resolveClaims(req);
      if (claims.role === "anon") {
        return NextResponse.json({ code: "UNAUTHORIZED", message: "Auth required to delete" }, { status: 401 });
      }
      const bucket = bucketAndPath[0];
      const body = await req.json().catch(() => null) as { prefixes?: unknown } | null;
      if (!Array.isArray(body?.prefixes) || body.prefixes.length === 0 || body.prefixes.length > 100) {
        return NextResponse.json({ code: "BAD_REQUEST", message: "Expected prefixes array (1..100)" }, { status: 400 });
      }

      const removed: Array<{ name: string }> = [];
      for (const prefix of body.prefixes) {
        if (typeof prefix !== "string" || prefix.length === 0 || prefix.length > 1024) {
          return NextResponse.json({ code: "BAD_PATH", message: "Invalid object prefix" }, { status: 400 });
        }
        const objectParts = prefix.split("/");
        let absPath: string;
        try {
          absPath = path.join(/* turbopackIgnore: true */ UPLOAD_ROOT, safeJoin([bucket, ...objectParts]));
        } catch {
          return NextResponse.json({ code: "BAD_PATH", message: "Unsafe object path" }, { status: 400 });
        }
        try {
          await fs.unlink(/* turbopackIgnore: true */ absPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        }
        try {
          await getPool().query(
            "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
            [bucket, prefix],
          );
        } catch {
          // Local object metadata is best-effort; the file deletion is authoritative.
        }
        removed.push({ name: prefix });
      }
      return NextResponse.json(removed, { status: 200 });
    }

    if (bucketAndPath.length < 2) {
      return NextResponse.json({ code: "BAD_PATH", message: "Expected /object/{bucket}/{path}" }, { status: 400 });
    }
    const bucket = bucketAndPath[0];
    const objectParts = bucketAndPath.slice(1);
    let objectPath: string;
    let absPath: string;
    try {
      objectPath = objectParts.join("/");
      absPath = path.join(/* turbopackIgnore: true */ UPLOAD_ROOT, safeJoin([bucket, ...objectParts]));
    } catch {
      return NextResponse.json({ code: "BAD_PATH", message: "Unsafe object path" }, { status: 400 });
    }

    if (req.method === "GET" || req.method === "HEAD") {
      if (!isPublicRead) {
        const claims = await resolveClaims(req);
        if (claims.role === "anon") {
          return NextResponse.json({ code: "UNAUTHORIZED", message: "Auth required for non-public objects" }, { status: 401 });
        }
      }
      let data: Buffer;
      try {
        data = await fs.readFile(/* turbopackIgnore: true */ absPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          return NextResponse.json({ code: "NOT_FOUND", message: "Object not found" }, { status: 404 });
        }
        throw error;
      }
      const ext = path.extname(absPath).toLowerCase();
      const mime = MIME[ext] || "application/octet-stream";
      const baseHeaders = {
        "Content-Type": mime,
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=3600",
      };

      if (req.method === "GET") {
        const rangeHeader = req.headers.get("range");
        if (rangeHeader) {
          const match = /^bytes=(\\d*)-(\\d*)$/.exec(rangeHeader);
          if (!match || rangeHeader.includes(",")) {
            return new NextResponse(null, {
              status: 416,
              headers: { ...baseHeaders, "Content-Range": `bytes */${data.length}` },
            });
          }
          const [, startRaw, endRaw] = match;
          let start: number;
          let end: number;
          if (startRaw === "") {
            const suffixLength = Number.parseInt(endRaw, 10);
            if (!Number.isFinite(suffixLength) || suffixLength <= 0 || data.length === 0) {
              return new NextResponse(null, {
                status: 416,
                headers: { ...baseHeaders, "Content-Range": `bytes */${data.length}` },
              });
            }
            start = Math.max(0, data.length - suffixLength);
            end = data.length - 1;
          } else {
            start = Number.parseInt(startRaw, 10);
            end = endRaw === "" ? data.length - 1 : Math.min(Number.parseInt(endRaw, 10), data.length - 1);
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= data.length || start > end) {
            return new NextResponse(null, {
              status: 416,
              headers: { ...baseHeaders, "Content-Range": `bytes */${data.length}` },
            });
          }
          const partial = data.subarray(start, end + 1);
          return new NextResponse(new Uint8Array(partial), {
            status: 206,
            headers: {
              ...baseHeaders,
              "Content-Length": String(partial.length),
              "Content-Range": `bytes ${start}-${end}/${data.length}`,
            },
          });
        }
      }

      return new NextResponse(req.method === "GET" ? new Uint8Array(data) : null, {
        status: 200,
        headers: { ...baseHeaders, "Content-Length": String(data.length) },
      });
    }

    if (req.method === "POST" || req.method === "PUT") {
      const claims = await resolveClaims(req);
      if (claims.role === "anon") {
        return NextResponse.json({ code: "UNAUTHORIZED", message: "Auth required to upload" }, { status: 401 });
      }
      const ext = path.extname(absPath).toLowerCase();
      const requestContentType = req.headers.get("content-type") || "";
      let buf: Buffer;
      let mime: string;

      if (/^multipart\/form-data(?:;|$)/i.test(requestContentType)) {
        // supabase-js sends Node File uploads as multipart with cacheControl
        // metadata and the binary part under an empty field name. Persist only
        // the file bytes; writing the whole envelope corrupts the stored image.
        const form = await req.formData();
        const filePart =
          form.get("") ??
          form.get("file") ??
          Array.from(form.values()).find((part) => typeof part !== "string");
        if (!filePart || typeof filePart === "string") {
          return NextResponse.json(
            { code: "BAD_MULTIPART", message: "Multipart upload is missing a file part" },
            { status: 400 }
          );
        }
        buf = Buffer.from(await filePart.arrayBuffer());
        mime = filePart.type || MIME[ext] || "application/octet-stream";
      } else {
        // Browser/raw binary clients send the file bytes directly.
        buf = Buffer.from(await req.arrayBuffer());
        mime = requestContentType.split(";")[0] || MIME[ext] || "application/octet-stream";
      }

      await fs.mkdir(/* turbopackIgnore: true */ path.dirname(absPath), { recursive: true });
      await fs.writeFile(/* turbopackIgnore: true */ absPath, buf);
      await objectRow(bucket, objectPath, buf.length, mime);
      return NextResponse.json({ Key: `${bucket}/${objectPath}`, Id: `${bucket}/${objectPath}`, path: objectPath, fullPath: `${bucket}/${objectPath}` }, { status: 200 });
    }

    if (req.method === "DELETE") {
      const claims = await resolveClaims(req);
      if (claims.role === "anon") {
        return NextResponse.json({ code: "UNAUTHORIZED", message: "Auth required to delete" }, { status: 401 });
      }
      try {
        await fs.unlink(/* turbopackIgnore: true */ absPath);
      } catch {
        /* уже нет — ок для идемпотентности */
      }
      return NextResponse.json([{ name: objectPath }], { status: 200 });
    }

    return NextResponse.json({ code: "METHOD_NOT_ALLOWED", message: `Method ${req.method} not supported` }, { status: 405 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "storage error";
    const status = message.includes("unsafe path") ? 400 : 500;
    return NextResponse.json({ code: "STORAGE_ERROR", message }, { status });
  }
}

export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
