import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { resolveSupabaseServerUrl, SUPABASE_COOKIE_NAME } from "@/lib/supabase/url";

import { clearSessionCookies } from "@/lib/session-cookies";
import { isUserSessionActive } from "@/lib/session-registry";
import { supabaseAdmin } from "@/lib/supabase/admin";


/**
 * GET /api/auth/session — проверка текущей сессии (единый контракт).
 *
 * Единственный источник — нативная Supabase GoTrue-сессия в стандартной SSR-cookie.
 * Возвращаем accessToken для socket.io handshake чата; refresh token остаётся в стандартной Supabase SSR-cookie.
 *
 * ZV33-8d FIX A (D1): заблокированный пользователь (profiles.is_blocked)
 * больше НЕ получает 200 + свежий accessToken — 403 {"error":"ACCOUNT_BLOCKED"}
 * + сессионные cookie очищаются (раньше блокировка гоняла сессию до истечения
 * JWT; login уже отказывал, а session/refresh продолжали поддерживать).
 *
 * Возвращает:
 *   - 200 + { user, accessToken? } если авторизован
 *   - 200 + { user: null } если не авторизован
 *   - 403 { error: "ACCOUNT_BLOCKED" } + cookie очищены, если заблокирован
 */

function clearAllAuthCookies(response: NextResponse, _request: NextRequest): NextResponse {
  // clearSessionCookies removes the base Supabase cookie, all supported chunks,
  // and legacy app cookies with a consistent Max-Age=0 contract.
  return clearSessionCookies(response);
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  // Единственный поддерживаемый источник сессии — стандартная Supabase SSR-cookie.
  // Legacy cd_session/cd_refresh удаляются и не принимаются как самостоятельная авторизация.
  const hasGoTrueCookie = request.cookies.getAll().some(({ name }) => name.startsWith("sb-"));
  if ((request.cookies.has("cd_session") || request.cookies.has("cd_refresh")) && !hasGoTrueCookie) {
    return clearSessionCookies(NextResponse.json({ user: null }, { status: 200 }));
  }

  // === 2. Supabase GoTrue-сессия ===
  const supabaseUrl = resolveSupabaseServerUrl();
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    return NextResponse.json({ user: null }, { status: 200 });
  }

  const response = NextResponse.json({});

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookieOptions: { name: SUPABASE_COOKIE_NAME, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" },
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value, options }) => {
          response.cookies.set(name, value, options);
        });
      },
    },
  });

  try {
    const { data: { user }, error } = await supabase.auth.getUser();

    if (error || !user) {
      return NextResponse.json({ user: null }, { status: 200 });
    }

    const { data: authSession } = await supabase.auth.getSession();
    const accessToken = authSession.session?.access_token;
    if (!accessToken) {
      return clearAllAuthCookies(NextResponse.json({ user: null }, { status: 200 }), request);
    }
    const claimsPart = accessToken.split(".")[1];
    const claims = JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8")) as { session_id?: string; sub?: string };
    if (!claims.session_id || claims.sub !== user.id ||
        !(await isUserSessionActive(claims.session_id, user.id))) {
      return clearAllAuthCookies(NextResponse.json({ user: null }, { status: 200 }), request);
    }

    const { data: sessionPolicy, error: sessionPolicyError } = await supabaseAdmin
      .from("user_sessions")
      .select("auth_method")
      .eq("id", claims.session_id)
      .eq("user_id", user.id)
      .is("revoked_at", null)
      .maybeSingle();
    if (sessionPolicyError || !sessionPolicy) {
      return clearAllAuthCookies(NextResponse.json({ error: "SESSION_VALIDATION_UNAVAILABLE" }, { status: 503 }), request);
    }
    if (sessionPolicy.auth_method === "password_recovery") {
      // The reset page needs only the account identifier. Never expose the
      // recovery access token or the full profile/roles to browser JavaScript.
      const { data: recoveryProfile, error: recoveryProfileError } = await supabase
        .from("profiles")
        .select("is_blocked, deleted_at")
        .eq("id", user.id)
        .maybeSingle();
      if (recoveryProfileError || !recoveryProfile) {
        return clearAllAuthCookies(NextResponse.json({ error: "SESSION_VALIDATION_UNAVAILABLE" }, { status: 503 }), request);
      }
      if (recoveryProfile.is_blocked || recoveryProfile.deleted_at) {
        return clearAllAuthCookies(NextResponse.json({ error: "ACCOUNT_UNAVAILABLE" }, { status: 403 }), request);
      }
      const recoveryResponse = NextResponse.json({
        user: { id: user.id, email: user.email },
        sessionMode: "password_recovery",
      }, { headers: { "Cache-Control": "no-store" } });
      for (const cookie of response.headers.getSetCookie()) {
        recoveryResponse.headers.append("Set-Cookie", cookie);
      }
      return recoveryResponse;
    }

    // Загрузить profile + roles
    const [profileRes, rolesRes] = await Promise.all([
      supabase.from("profiles").select("*").eq("id", user.id).single(),
      supabase.from("user_roles").select("role, is_active").eq("user_id", user.id).eq("is_active", true),
    ]);

    // GoTrue identity is not sufficient: profile and active roles must both
    // be available before the browser receives an authenticated user object.
    if (profileRes.error || !profileRes.data || rolesRes.error) {
      console.error("[auth/session] GoTrue profile/roles validation failed:", {
        profile: profileRes.error?.message || (!profileRes.data ? "profile missing" : null),
        roles: rolesRes.error?.message || null,
      });
      return clearAllAuthCookies(NextResponse.json(
        { error: "SESSION_VALIDATION_UNAVAILABLE" },
        { status: 503 }
      ), request);
    }
    if (profileRes.data.deleted_at) {
      return clearAllAuthCookies(NextResponse.json(
        { error: "ACCOUNT_DELETED" },
        { status: 403 }
      ), request);
    }

    // ZV33-8d FIX A: заблокированный через GoTrue-сессию — тот же контракт 403
    if (profileRes.data?.is_blocked) {
      const blockedResponse = NextResponse.json(
        { error: "ACCOUNT_BLOCKED", message: "Аккаунт заблокирован" },
        { status: 403 }
      );
      return clearAllAuthCookies(blockedResponse, request);
    }

    const finalResponse = NextResponse.json({
      user: {
        id: user.id,
        email: user.email,
        name: profileRes.data?.name || user.email?.split("@")[0],
        avatar_url: profileRes.data?.avatar_url || user.user_metadata?.avatar_url || null,
        roles: (rolesRes.data || []).map((r) => r.role),
      },
      profile: profileRes.data,
      accessToken,
      sessionMode: "gotrue",
      expires: authSession.session?.expires_at ? authSession.session.expires_at * 1000 : null,
    });
    // Preserve any cookie refresh performed by @supabase/ssr during getUser/getSession.
    for (const cookie of response.headers.getSetCookie()) {
      finalResponse.headers.append("Set-Cookie", cookie);
    }
    return finalResponse;
  } catch (e) {
    return NextResponse.json(
      { error: (e as Error).message },
      { status: 500 }
    );
  }
}
