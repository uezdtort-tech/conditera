/**
 * POST /api/auth/refresh — refresh исключительно через Supabase GoTrue.
 * Никакие app-JWT и собственные refresh-JTI больше не выпускаются.
 */
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { isUserSessionActive } from "@/lib/session-registry";
import { setSessionCookies, clearSessionCookies, SESSION_COOKIE, REFRESH_COOKIE } from "@/lib/session-cookies";
import { safeJsonBody } from "@/lib/http-helpers";
import { enforceRateLimit, getClientIP } from "@/lib/rate-limit";

export const runtime = "nodejs";

interface RefreshRequestBody { refreshToken?: string; }

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const ip = getClientIP(request);
    const blocked = await enforceRateLimit(request, `auth-refresh:${ip}`, 10, 60_000);
    if (blocked) return blocked;

    const { data: body } = await safeJsonBody<RefreshRequestBody>(request);
    const refreshToken = (typeof body?.refreshToken === "string" ? body.refreshToken.trim() : "")
      || request.cookies.get(REFRESH_COOKIE)?.value?.trim() || "";
    const accessToken = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "").trim()
      || request.cookies.get(SESSION_COOKIE)?.value?.trim() || "";

    if (!refreshToken || !accessToken) {
      return NextResponse.json({ error: "GoTrue access и refresh tokens обязательны" }, { status: 400 });
    }

    const url = process.env.SUPABASE_INTERNAL_URL?.trim() || process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
    if (!url || !anonKey) {
      return NextResponse.json({ error: "Сервис авторизации временно недоступен" }, { status: 503 });
    }

    const client = createClient(url, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { data, error } = await client.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    if (error || !data.session || !data.user) {
      const response = clearSessionCookies(NextResponse.json(
        { error: "Сессия истекла или отозвана. Войдите снова." }, { status: 401 }
      ));
      return response;
    }

    const claimsPart = data.session.access_token.split(".")[1];
    const claims = JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8")) as { session_id?: string; sub?: string };
    if (!claims.session_id || claims.sub !== data.user.id ||
        !(await isUserSessionActive(claims.session_id, data.user.id))) {
      return clearSessionCookies(NextResponse.json(
        { error: "Сессия завершена или отозвана. Войдите снова." }, { status: 401 }
      ));
    }

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id, is_blocked, deleted_at")
      .eq("id", data.user.id)
      .maybeSingle();
    if (profileError || !profile) {
      return NextResponse.json({ error: "Не удалось проверить профиль" }, { status: 503 });
    }
    if (profile.deleted_at || profile.is_blocked) {
      return clearSessionCookies(NextResponse.json(
        { error: profile.deleted_at ? "ACCOUNT_DELETED" : "ACCOUNT_BLOCKED" }, { status: 403 }
      ));
    }

    const response = NextResponse.json({
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresAt: data.session.expires_at,
    });
    return setSessionCookies(response, {
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
    });
  } catch (error) {
    console.error("[auth/refresh] GoTrue refresh failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Не удалось обновить сессию" }, { status: 503 });
  }
}
