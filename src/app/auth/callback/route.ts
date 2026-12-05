import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { resolveSupabaseServerUrl } from "@/lib/supabase/url";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { setSessionCookies, clearSessionCookies } from "@/lib/session-cookies";
import { createTfaLoginToken } from "@/lib/auth/tfa-challenge";
import {
  createUserSession,
  revokeAllUserSessions,
  NEW_DEVICE_LOGIN_BLOCKED,
  SESSION_POLICY_UNAVAILABLE,
  revokeUnregisteredGoTrueSession,
} from "@/lib/session-registry";

export const runtime = "nodejs";

function safeReturnTo(value: string | null, flow: string, origin: string): string {
  const fallback = flow === "recovery" ? "/auth/reset-password" : "/dashboard";
  if (!value || !value.startsWith("/") || value.startsWith("//") ||
      value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return fallback;
  try {
    const target = new URL(value, origin);
    if (target.origin !== origin) return fallback;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return fallback;
  }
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
  response.cookies.set("conditera_recovery_flow", "", {
    httpOnly: true, sameSite: "lax",
    secure: request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https",
    maxAge: 0, path: "/auth/callback",
  });
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  return response;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const code = request.nextUrl.searchParams.get("code");
  const tokenHash = request.nextUrl.searchParams.get("token_hash");
  const flowValue = request.nextUrl.searchParams.get("flow");
  const recoveryState = request.nextUrl.searchParams.get("recoveryState");
  const recoveryCookie = request.cookies.get("conditera_recovery_flow")?.value;
  const isRecoveryFlow = flowValue === "recovery" &&
    Boolean(recoveryState && recoveryCookie && recoveryState === recoveryCookie);
  if (flowValue === "recovery" && !isRecoveryFlow) {
    return redirectWithError(request, "Ссылка восстановления недействительна или открыта не в том браузере. Запросите новую.");
  }
  const flow = isRecoveryFlow ? "recovery" : flowValue === "signup" ? "signup" : "magic";
  const otpType = request.nextUrl.searchParams.get("type");
  const returnTo = flow === "recovery"
    ? "/auth/reset-password"
    : safeReturnTo(request.nextUrl.searchParams.get("returnTo"), flow, request.nextUrl.origin);
  const supportedOtpType = otpType === "signup" || otpType === "email_change" || otpType === "recovery" || otpType === "magiclink"
    ? otpType
    : null;
  const otpFlowMatches =
    (flow === "signup" && supportedOtpType === "signup") ||
    (flow === "recovery" && supportedOtpType === "recovery") ||
    (flow === "magic" && (supportedOtpType === "magiclink" || supportedOtpType === "email_change"));
  const shouldVerifyOtp = Boolean(tokenHash && otpFlowMatches);
  if (!code && !shouldVerifyOtp) {
    return redirectWithError(request, "Ссылка недействительна или уже использована. Запросите новую.");
  }

  const supabaseUrl = resolveSupabaseServerUrl();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) {
    return redirectWithError(request, "Сервис авторизации временно недоступен.");
  }

  // The PKCE verifier was written by /api/auth/magic-link or
  // /api/auth/password/reset and is read from the same browser cookie here.
  const response = NextResponse.redirect(new URL(returnTo, request.url), 302);
  const auth = createServerClient(supabaseUrl, anonKey, {
    auth: { flowType: "pkce", autoRefreshToken: false, persistSession: true, detectSessionInUrl: false },
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (cookies) => {
        cookies.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });

  let unregisteredSessionTokens: { access_token: string; refresh_token: string } | null = null;
  try {
    const { data, error } = shouldVerifyOtp
      ? await auth.auth.verifyOtp({ token_hash: tokenHash!, type: supportedOtpType! })
      : await auth.auth.exchangeCodeForSession(code!);
    if (data.session) {
      unregisteredSessionTokens = {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
      };
    }
    if (error || !data.session || !data.user?.id) {
      if (unregisteredSessionTokens) {
        await revokeUnregisteredGoTrueSession(unregisteredSessionTokens);
        unregisteredSessionTokens = null;
      }
      console.warn("[auth/callback] code exchange failed:", error?.message ?? "session missing");
      return redirectWithError(request, "Не удалось подтвердить ссылку. Запросите новую.");
    }

    const userId = data.user.id;
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id, email, name, account_type, two_factor_enabled, is_blocked, deleted_at")
      .eq("id", userId)
      .maybeSingle();
    if (profileError || !profile || profile.deleted_at || profile.is_blocked) {
      await revokeUnregisteredGoTrueSession(unregisteredSessionTokens!);
      unregisteredSessionTokens = null;
      return redirectWithError(request, "Аккаунт недоступен. Обратитесь в поддержку.");
    }

    if (flow === "recovery") {
      // Keep this verified recovery session, but revoke every other native
      // GoTrue session before allowing the password to be changed.
      const { error: otherSessionsRevokeError } = await auth.auth.signOut({ scope: "others" });
      if (otherSessionsRevokeError) {
        console.error("[auth/callback] GoTrue recovery session revocation failed:", otherSessionsRevokeError.message);
        await revokeUnregisteredGoTrueSession(unregisteredSessionTokens!);
        unregisteredSessionTokens = null;
        return redirectWithError(request, "Не удалось безопасно завершить другие устройства. Запросите новую ссылку.");
      }

      // The email recovery link is verified before removing the legacy bcrypt
      // fallback. Otherwise /api/auth/login could keep rejecting the new
      // GoTrue password because an older profiles.password_hash still exists.
      const { error: legacyHashCleanupError } = await supabaseAdmin
        .from("profiles")
        .update({ password_hash: null })
        .eq("id", userId)
        .not("password_hash", "is", null);
      if (legacyHashCleanupError) {
        console.error("[auth/callback] legacy password cleanup failed:", legacyHashCleanupError.message);
        await revokeUnregisteredGoTrueSession(unregisteredSessionTokens!);
        unregisteredSessionTokens = null;
        return redirectWithError(request, "Не удалось безопасно подготовить восстановление пароля. Запросите новую ссылку.");
      }
    }

    // GoTrue меняет email только после прохождения собственного подтверждения.
    // Синхронизируем профиль по уже подтверждённому пользователю, не раньше.
    const confirmedEmail = data.user.email?.trim().toLowerCase();
    if (confirmedEmail && confirmedEmail !== profile.email?.toLowerCase()) {
      const { error: emailSyncError } = await supabaseAdmin
        .from("profiles")
        .update({ email: confirmedEmail })
        .eq("id", userId);
      if (emailSyncError) {
        console.error("[auth/callback] confirmed email profile sync failed:", emailSyncError.message);
        await revokeUnregisteredGoTrueSession(unregisteredSessionTokens!);
        unregisteredSessionTokens = null;
        return redirectWithError(request, "Не удалось обновить профиль после подтверждения email.");
      }
    }

    const sessionId = readGoTrueSessionId(data.session.access_token);
    if (!sessionId) {
      await revokeUnregisteredGoTrueSession(unregisteredSessionTokens!);
      unregisteredSessionTokens = null;
      return redirectWithError(request, "Не удалось подтвердить идентификатор сессии.");
    }

    const { data: roleRows, error: rolesError } = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("is_active", true);
    if (rolesError) {
      await revokeUnregisteredGoTrueSession(unregisteredSessionTokens!);
      unregisteredSessionTokens = null;
      return redirectWithError(request, "Не удалось проверить права пользователя.");
    }
    const roles = (roleRows || []).map((row: { role: string }) => row.role);
    if (roles.length === 0) {
      const { error: roleInsertError } = await supabaseAdmin
        .from("user_roles")
        .insert({ user_id: userId, role: "CUSTOMER", is_active: true });
      if (roleInsertError) {
        await revokeUnregisteredGoTrueSession(unregisteredSessionTokens!);
        unregisteredSessionTokens = null;
        return redirectWithError(request, "Не удалось восстановить роль покупателя.");
      }
      roles.push("CUSTOMER");
    }

    // Magic links and recovery links are only the first factor. Do not expose
    // a full GoTrue session until the second factor has been verified.
    if ((flow === "magic" || flow === "recovery") && profile.two_factor_enabled) {
      const email = profile.email || confirmedEmail || data.user.email || "";
      const tfaTempToken = await createTfaLoginToken({
        userId,
        email,
        roles,
        accountType: profile.account_type || "individual",
        authMethod: flow === "recovery" ? "password_recovery" : "two_factor",
        goTrueSession: {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
        },
      });
      const challengeUrl = new URL("/login", request.url);
      challengeUrl.searchParams.set("twoFactor", "1");
      challengeUrl.searchParams.set("returnTo", returnTo);
      const challengeResponse = clearSessionCookies(NextResponse.redirect(challengeUrl, 302));
      const secureCookies = request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
      challengeResponse.cookies.set("conditera_tfa_challenge", tfaTempToken, {
        httpOnly: true,
        sameSite: "lax",
        secure: secureCookies,
        maxAge: 5 * 60,
        path: "/api/auth/2fa/oauth-challenge",
      });
      challengeResponse.cookies.set("conditera_recovery_flow", "", {
        httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 0, path: "/auth/callback",
      });
      challengeResponse.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
      // The encrypted challenge now owns these tokens; the 2FA endpoint will
      // register or revoke this exact GoTrue session.
      unregisteredSessionTokens = null;
      return challengeResponse;
    }

    // Recovery is an explicit account-recovery action: terminate previous devices
    // before registering the new recovery session. A normal magic link obeys the
    // existing-device rule and cannot silently move an account to another device.
    if (flow === "recovery") {
      await revokeAllUserSessions(userId, undefined, "password_recovery");
    }

    const authMethod = flow === "recovery"
      ? "password_recovery"
      : flow === "signup"
        ? "registration"
        : "magic_link";
    await createUserSession(userId, request, authMethod, sessionId);
    unregisteredSessionTokens = null;

    const finalResponse = await setSessionCookies(response, request, {
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
    });
    finalResponse.cookies.set("conditera_recovery_flow", "", {
      httpOnly: true, sameSite: "lax",
      secure: request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https",
      maxAge: 0, path: "/auth/callback",
    });
    finalResponse.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    if (flow === "signup") {
      import("@/lib/email")
        .then(({ sendTemplateEmail }) => sendTemplateEmail("welcome", {
          to: profile.email,
          toName: profile.name || undefined,
          userId,
          params: { name: profile.name || "Пользователь", email: profile.email },
        }))
        .catch((welcomeError) => console.warn("[auth/callback] welcome email failed:", welcomeError));
    }
    return finalResponse;
  } catch (error) {
    if (unregisteredSessionTokens) {
      await revokeUnregisteredGoTrueSession(unregisteredSessionTokens);
      unregisteredSessionTokens = null;
    }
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
