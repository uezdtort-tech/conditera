/**
 * /auth/v1/[...path] — локальный same-origin proxy к настоящему Supabase GoTrue.
 *
 * REST /rest/v1 остаётся на локальном PostgREST shim, а Auth API проксируется
 * в отдельный GoTrue endpoint через SUPABASE_AUTH_URL. Если GoTrue не задан,
 * локальный режим возвращает явную 501-ошибку и не подменяет его app-JWT.
 *
 * В production этот маршрут закрыт: публичный Kong/Caddy маршрутизирует
 * /auth/v1 напрямую в GoTrue.
 */
import { NextRequest, NextResponse } from "next/server";
import { isLocalSupabaseShimAllowed } from "@/lib/supabase/local-shim";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path?: string[] }> };

async function handle(request: NextRequest, context: Ctx): Promise<NextResponse> {
  if (!isLocalSupabaseShimAllowed()) {
    return NextResponse.json(
      { code: "NOT_FOUND", message: "Endpoint not found" },
      { status: 404 },
    );
  }

  const configuredAuthUrl = process.env.SUPABASE_AUTH_URL?.trim();
  const internalUrl = process.env.SUPABASE_INTERNAL_URL?.trim();
  const directGoTrue = Boolean(configuredAuthUrl);
  const authUrl = (configuredAuthUrl || (
    internalUrl && !/^https?:\/\/(localhost|127\.0\.0\.1)(:3000)?\/?$/.test(internalUrl)
      ? internalUrl
      : ""
  )).replace(/\/$/, "");
  if (!authUrl) {
    const { path } = await context.params;
    return NextResponse.json(
      {
        code: "LOCAL_GOTRUE_UNAVAILABLE",
        msg: "Local runtime requires SUPABASE_AUTH_URL. No app-JWT fallback is available.",
        requestedPath: (path ?? []).join("/"),
      },
      { status: 501 },
    );
  }

  try {
    const { path } = await context.params;
    const suffix = (path ?? []).map((part) => encodeURIComponent(part)).join("/");
    // SUPABASE_AUTH_URL is a direct GoTrue origin (no /auth/v1 prefix);
    // the fallback internal URL is Kong and must retain the public API prefix.
    const upstreamPath = directGoTrue ? `/${suffix}` : `/auth/v1/${suffix}`;
    const upstreamUrl = new URL(upstreamPath, authUrl);
    upstreamUrl.search = request.nextUrl.search;

    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("connection");
    headers.delete("content-length");

    const body = ["GET", "HEAD", "OPTIONS"].includes(request.method)
      ? undefined
      : await request.arrayBuffer();

    const upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      cache: "no-store",
    });

    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.delete("content-encoding");
    responseHeaders.delete("content-length");
    const setCookies = upstream.headers.getSetCookie();
    responseHeaders.delete("set-cookie");

    const response = new NextResponse(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
    for (const cookie of setCookies) response.headers.append("Set-Cookie", cookie);
    return response;
  } catch (error) {
    console.error("[auth-proxy] GoTrue request failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json(
      { code: "GOTRUE_UNAVAILABLE", message: "Supabase Auth is temporarily unavailable" },
      { status: 503, headers: { "Retry-After": "30" } },
    );
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const OPTIONS = handle;
