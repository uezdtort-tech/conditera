/**
 * POST /api/auth/login — вход по email и паролю.
 *
 * Логика:
 *   1. Anti-fraud и строгая валидация входных данных.
 *   2. Загрузка профиля и проверка блокировки/удаления.
 *   3. Legacy bcrypt допускается только для миграции пароля в GoTrue.
 *   4. Проверка пароля выполняется Supabase Auth; при недоступности — отказ.
 *   5. При включённой 2FA выдаётся только короткоживущий challenge.
 *   6. Без 2FA создаётся GoTrue-сессия; app-JWT пока сохраняется как
 *      переходный транспорт для существующих API и реестра устройств.
 *
 * Anti-fraud: 20 попыток в час с IP (через @/lib/anti-fraud)
 *
 * Соответствует таблице: profiles (поиск по email + is_blocked + tfa_enabled + tfa_secret)
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getSupabaseServer, createSupabaseAuthProbeClient } from "@/lib/supabase/server";
import {
  verifyPassword,
  createTfaLoginToken,
} from "@/lib/auth";
import { safeJsonBody } from "@/lib/http-helpers";
import { setSessionCookies } from "@/lib/session-cookies";
import { createUserSession, setSessionRefreshJti, NEW_DEVICE_LOGIN_BLOCKED, SESSION_POLICY_UNAVAILABLE } from "@/lib/session-registry";

export const runtime = "nodejs";

const FRAUD_ACTION = "login";
const MAX_LOGIN_ATTEMPTS_PER_HOUR = 20;

interface LoginRequestBody {
  email: string;
  password: string;
}

interface SanitizedUser {
  id: string;
  email: string;
  name: string | null;
  phone: string | null;
  roles: string[];
  accountType: string;
  city: string | null;
  bonusBalance: number;
  loyaltyLevel: string;
  isVerified: boolean;
}

/**
 * Получить роли пользователя из таблицы user_roles.
 */
async function getUserRoles(userId: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("is_active", true);
  if (error) {
    console.error("[login] active role lookup failed; refusing to issue session:", error.message);
    throw new Error("Не удалось проверить права доступа");
  }
  return (data || []).map((r: any) => r.role as string);
}

/**
 * POST /api/auth/login — войти по email и паролю.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    // 1. Anti-fraud: не более 20 попыток логина в час с IP
    const { checkFraudLimit } = await import("@/lib/anti-fraud");
    const fraudCheck = await checkFraudLimit(request, FRAUD_ACTION);
    if (!fraudCheck.allowed) {
      const retryAfter = Math.ceil((fraudCheck.resetAt - Date.now()) / 1000);
      return NextResponse.json(
        { error: fraudCheck.reason, retryAfter },
        {
          status: 429,
          headers: { "Retry-After": String(retryAfter) },
        }
      );
    }

    const { data: body, error: parseErr } = await safeJsonBody<LoginRequestBody>(request);
    if (parseErr || !body) {
      return NextResponse.json(
        { error: "Невалидный JSON в теле запроса" },
        { status: 400 }
      );
    }
    const { email, password } = body;

    // 2. Валидация
    if (!email || !password) {
      return NextResponse.json(
        { error: "Email и пароль обязательны" },
        { status: 400 }
      );
    }
    if (typeof email !== "string" || typeof password !== "string") {
      return NextResponse.json(
        { error: "Email и пароль должны быть строками" },
        { status: 400 }
      );
    }

    const emailLower = email.toLowerCase();

    // 3. Найти пользователя в profiles
    const { data: user, error } = await supabaseAdmin
      .from("profiles")
      .select(
        `
        id, email, name, phone, password_hash, is_blocked, blocked_reason,
        account_type, city, bonus_balance, loyalty_level, is_verified, deleted_at,
        two_factor_enabled, two_factor_secret, last_login_at
      `
      )
      .eq("email", emailLower)
      .maybeSingle();


    if (error || !user) {
      return NextResponse.json(
        { error: "Неверный email или пароль" },
        { status: 401 }
      );
    }

    // 4. Проверка блокировки и удаления аккаунта
    if (user.deleted_at) {
      return NextResponse.json({ error: "Аккаунт удалён и больше не может использоваться" }, { status: 403 });
    }
    if (user.is_blocked) {
      return NextResponse.json(
        { error: `Аккаунт заблокирован: ${user.blocked_reason || "причина не указана"}` },
        { status: 403 }
      );
    }

    // 5. GoTrue — единственный источник истины для проверки пароля.
    // Для legacy-аккаунтов старый bcrypt-хеш используется однократно как
    // proof-of-knowledge, после чего пароль синхронизируется в GoTrue.
    // Ни при каких условиях app-JWT не выдаётся только по локальному хешу.
    let isValid = false;
    let verifiedGoTrueSession: { access_token: string; refresh_token: string } | null = null;
    if (user.password_hash) {
      const legacyPasswordValid = await verifyPassword(password, user.password_hash);
      if (!legacyPasswordValid) {
        return NextResponse.json(
          { error: "Неверный email или пароль" },
          { status: 401 }
        );
      }
      try {
        const { error: syncError } = await supabaseAdmin.auth.admin.updateUserById(
          user.id,
          { password }
        );
        if (syncError) {
          console.error("[login] legacy password migration to GoTrue failed:", syncError.message);
          return NextResponse.json(
            { error: "Сервис авторизации временно недоступен. Повторите попытку позже." },
            { status: 503, headers: { "Retry-After": "30" } }
          );
        }
      } catch (syncError) {
        console.error("[login] legacy password migration threw:", syncError);
        return NextResponse.json(
          { error: "Сервис авторизации временно недоступен. Повторите попытку позже." },
          { status: 503, headers: { "Retry-After": "30" } }
        );
      }
    }

    try {
      const probe = createSupabaseAuthProbeClient();
      const { data: probeData, error: probeError } = await probe.auth.signInWithPassword({
        email: emailLower,
        password,
      });
      isValid = !probeError && Boolean(probeData.session && probeData.user?.id === user.id);
      if (isValid && probeData.session) {
        verifiedGoTrueSession = {
          access_token: probeData.session.access_token,
          refresh_token: probeData.session.refresh_token,
        };
      }
    } catch (probeError) {
      console.error("[login] GoTrue password verification unavailable:", probeError);
      return NextResponse.json(
        { error: "Сервис авторизации временно недоступен. Повторите попытку позже." },
        { status: 503, headers: { "Retry-After": "30" } }
      );
    }
    if (!isValid) {
      return NextResponse.json(
        { error: "Неверный email или пароль" },
        { status: 401 }
      );
    }

    // Получить роли пользователя
    const userRoles = await getUserRoles(user.id);

    // 6. 2FA GATE
    if (user.two_factor_enabled && user.two_factor_secret) {
      const tfaTempToken = await createTfaLoginToken({
        userId: user.id,
        email: user.email,
        roles: userRoles,
        accountType: user.account_type,
        goTrueSession: verifiedGoTrueSession!,
      });

      return NextResponse.json({
        tfaRequired: true,
        tfaTempToken,
        message: "Введите код из приложения-аутентификатора",
      });
    }

    // 7. Без 2FA — выдать токены

    // 7.a Создаём браузерную GoTrue-сессию после проверки пароля.
    // Для аккаунтов с 2FA маршрут выше вернул challenge и не дошёл сюда.
    // Email confirmation не обходится автоматическим admin-confirm.
    let nativeSession: { access_token: string; refresh_token: string; user: { id: string } } | null = null;
    try {
      const ssr = await getSupabaseServer();
      const { data: signedIn, error: signInError } = await ssr.auth.signInWithPassword({
        email: emailLower,
        password,
      });
      if (signInError || !signedIn.session || signedIn.user?.id !== user.id) {
        console.error("[login] GoTrue session creation failed:", signInError?.message || "session missing");
        return NextResponse.json(
          { error: "Не удалось создать защищённую сессию. Проверьте подтверждение email и повторите вход." },
          { status: 401 }
        );
      }
      nativeSession = { access_token: signedIn.session.access_token, refresh_token: signedIn.session.refresh_token, user: { id: signedIn.user.id } };
    } catch (sessionError) {
      console.error("[login] GoTrue session creation unavailable:", sessionError);
      return NextResponse.json(
        { error: "Сервис авторизации временно недоступен. Повторите попытку позже." },
        { status: 503, headers: { "Retry-After": "30" } }
      );
    }

    if (!nativeSession) throw new Error("GoTrue session was not established");
    const sessionClaimsPart = nativeSession.access_token.split(".")[1];
    const sessionClaims = JSON.parse(Buffer.from(sessionClaimsPart, "base64url").toString("utf8")) as { session_id?: string };
    if (!sessionClaims.session_id) throw new Error("GoTrue access token has no session_id claim");

    // Register the actual GoTrue session, not a parallel app-JWT session.
    await createUserSession(user.id, request, "password", sessionClaims.session_id);

    // Обновить last_login_at (non-blocking)
    supabaseAdmin
      .from("profiles")
      .update({ last_login_at: new Date().toISOString() })
      .eq("id", user.id)
      .then(() => { /* fire-and-forget */ });

    // 8. Sanitize response
    const safeUser: SanitizedUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      roles: userRoles,
      accountType: user.account_type,
      city: user.city,
      bonusBalance: Number(user.bonus_balance) || 0,
      loyaltyLevel: user.loyalty_level,
      isVerified: Boolean(user.is_verified),
    };

    const response = NextResponse.json({
      user: safeUser,
      accessToken: nativeSession.access_token,
      refreshToken: nativeSession.refresh_token,
    });
    // Cookie-сессия — каноничный канал для браузера: после этого все API,
    // читающие getUserFromRequest(), работают без ручного Bearer-заголовка.
    return setSessionCookies(response, { accessToken: nativeSession.access_token, refreshToken: nativeSession.refresh_token });
  } catch (error: any) {
    if (error?.message === NEW_DEVICE_LOGIN_BLOCKED) {
      return NextResponse.json({ error: "Вход с нового устройства заблокирован. Сначала завершите активный сеанс на прежнем устройстве." }, { status: 403 });
    }
    if (error?.message === "ACCOUNT_SESSION_REPLACED_BY_CONCURRENT_LOGIN") {
      return NextResponse.json(
        { error: "ACCOUNT_SESSION_REPLACED_BY_CONCURRENT_LOGIN", message: "Другой вход одновременно заменил этот сеанс. Повторите вход." },
        { status: 409 }
      );
    }
    if (error?.message === SESSION_POLICY_UNAVAILABLE) {
      return NextResponse.json({ error: "Не удалось безопасно проверить активные устройства. Повторите попытку позже." }, { status: 503 });
    }
    console.error("Login error:", error?.message);
    return NextResponse.json(
      { error: "Внутренняя ошибка сервера", detail: error?.message },
      { status: 500 }
    );
  }
}
