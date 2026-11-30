import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAuthProbeClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { setSessionCookies, clearSessionCookies } from "@/lib/session-cookies";
import {
  createUserSession,
  revokeAllUserSessions,
  NEW_DEVICE_LOGIN_BLOCKED,
  SESSION_POLICY_UNAVAILABLE,
} from "@/lib/session-registry";

export const runtime = "nodejs";

function safeReturnTo(value: string | null, flow: string): string {
  const fallback = flow === "recovery" ? "/auth/reset-password" : "/dashboard";
  if (!value || !value.startsWith("/") || value.startsWith("//")) return fallback;
  return value;
}

function readGoTrueSessionId(accessToken: string): string | null {
  try {
    const payload = JSON.parse(
      Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8")
    ) as { session_id?: string; sub?: string };
    return payload.session_id ?? null;
  } catch {
    return null;
  }
}

function redirectWithError(request: NextRequest, message: string): NextResponse {
  const target = new URL("/login", request.url);
  target.searchParams.set("authError", message);
  const response = clearSessionCookies(NextResponse.redirect(target, 302));
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  return response;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const code = request.nextUrl.searchParams.get("code");
  const flow = request.nextUrl.searchParams.get("flow") === "recovery" ? "recovery" : "magic";
  const returnTo = safeReturnTo(request.nextUrl.searchParams.get("returnTo"), flow);
  if (!code) return redirectWithError(request, "Ссылка недействительна или уже использована. Запросите новую.");

  const auth = createSupabaseAuthProbeClient();
  try {
    const { data, error } = await auth.auth.exchangeCodeForSession(code);
    if (error || !data.session || !data.user?.id) {
      console.warn("[auth/callback] code exchange failed:", error?.message ?? "session missing");
      return redirectWithError(request, "Не удалось подтвердить ссылку. Запросите новую.");
    }

    const userId = data.user.id;
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id, is_blocked, deleted_at")
      .eq("id", userId)
      .maybeSingle();
    if (profileError || !profile || profile.deleted_at || profile.is_blocked) {
      await auth.auth.signOut({ scope: "local" }).catch(() => undefined);
      return redirectWithError(request, "Аккаунт недоступен. Обратитесь в поддержку.");
    }

    const sessionId = readGoTrueSessionId(data.session.access_token);
    if (!sessionId) {
      await auth.auth.signOut({ scope: "local" }).catch(() => undefined);
      return redirectWithError(request, "Не удалось подтвердить идентификатор сессии.");
    }

    // Recovery is an explicit account-recovery action: terminate previous devices
    // before registering the new recovery session. A normal magic link obeys the
    // existing-device rule and cannot silently move an account to another device.
    if (flow === "recovery") {
      await revokeAllUserSessions(userId, undefined, "password_recovery");
    }

    await createUserSession(
      userId,
      request,
      flow === "recovery" ? "password_recovery" : "magic_link",
      sessionId
    );

    const response = NextResponse.redirect(new URL(returnTo, request.url), 302);
    const finalResponse = await setSessionCookies(response, request, {
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
    });
    finalResponse.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    return finalResponse;
  } catch (error) {
    await auth.auth.signOut({ scope: "local" }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    if (detail === NEW_DEVICE_LOGIN_BLOCKED) {
      return redirectWithError(request, "Вход с нового устройства заблокирован. Завершите активный сеанс на прежнем устройстве.");
    }
    if (detail === SESSION_POLICY_UNAVAILABLE) {
      return redirectWithError(request, "Не удалось безопасно проверить активные устройства. Повторите попытку позже.");
    }
    console.error("[auth/callback] failed:", detail);
    return redirectWithError(request, "Не удалось завершить вход. Запросите новую ссылку.");
  }
}
