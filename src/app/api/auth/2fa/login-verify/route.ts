/**
 * POST /api/auth/2fa/login-verify — второй шаг логина с 2FA.
 *
 * Flow:
 *   1. POST /api/auth/login → пароль верный, two_factor_enabled=true
 *      → возвращает { tfaRequired: true, tfaTempToken }
 *   2. POST /api/auth/2fa/login-verify { tfaTempToken, code | backupCode }
 *      → проверяет TOTP-код или backup-код
 *      → в случае успеха выдаёт access/refresh токены
 *
 * tfaTempToken — короткоживущий (5 минут) JWT с claim tfa_pending=true.
 *
 * Поддерживаются:
 *   - 6-значный TOTP-код из приложения-аутентификатора
 *   - 8-символьный backup-код XXXX-XXXX (одноразовый, расходуется)
 *
 * Auth: PUBLIC (использует tfaTempToken вместо обычной авторизации)
 *
 * Соответствует таблице: profiles (поиск по id + two_factor_secret + two_factor_backup_codes)
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  verifyTfaLoginToken,
  decryptTfaGoTrueSession,
} from "@/lib/auth/tfa-challenge";
import { safeJsonBody } from "@/lib/http-helpers";
import { setSessionCookies } from "@/lib/session-cookies";
import { createSupabaseAuthProbeClient } from "@/lib/supabase/server";
import { createUserSession, isUserSessionActive, revokeAllUserSessions, revokeUnregisteredGoTrueSession, NEW_DEVICE_LOGIN_BLOCKED, SESSION_POLICY_UNAVAILABLE } from "@/lib/session-registry";
import {
  verifyTotp,
  decryptSecret,
  verifyBackupCode,
  hashBackupCode,
} from "@/lib/totp";
import { enforceRateLimit, getClientIP } from "@/lib/rate-limit";

export const runtime = "nodejs";

interface LoginVerifyRequestBody {
  tfaTempToken: string;
  code?: string;
  backupCode?: string;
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
}

/**
 * Получить роли пользователя из user_roles.
 */
async function getUserRoles(userId: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("is_active", true);
  if (error) {
    console.error("[2fa/login-verify] active role lookup failed; refusing to issue session:", error.message);
    throw new Error("Не удалось проверить права доступа");
  }
  return (data || []).map((r: any) => r.role as string);
}

/**
 * POST /api/auth/2fa/login-verify — второй шаг логина с 2FA.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  let goTrueTokens: { access_token: string; refresh_token: string } | null = null;
  try {
    const { data: body, error: parseErr } = await safeJsonBody<LoginVerifyRequestBody>(request);
    if (parseErr || !body) {
      return NextResponse.json(
        { error: "Невалидный JSON в теле запроса" },
        { status: 400 }
      );
    }
    const { tfaTempToken, code, backupCode } = body;

    if (!tfaTempToken || typeof tfaTempToken !== "string") {
      return NextResponse.json(
        { error: "Не передан tfaTempToken" },
        { status: 400 }
      );
    }

    if (!code && !backupCode) {
      return NextResponse.json(
        { error: "Передайте code (6 цифр TOTP) или backupCode (XXXX-XXXX)" },
        { status: 400 }
      );
    }

    // 0. Анти-брутфорс второй ступени (Z-v20, P1 security):
    //    - 5 попыток подбора кода на один temp-токен (TTL токена 5 минут —
    //      окно лимита равно жизни токена, т.е. не более 5 попыток всего);
    //    - 20 попыток на IP за 5 минут (страховка от перебора многих токенов).
    //    Без этого 6-значный TOTP можно подбирать неограниченно в течение
    //    жизни temp-токена. Login (первая ступень) уже ограничен 20/ч.
    const ip = getClientIP(request);
    const perTokenBlocked = await enforceRateLimit(
      request,
      `tfa-code:${tfaTempToken}`,
      5,
      5 * 60_000
    );
    if (perTokenBlocked) return perTokenBlocked as unknown as NextResponse;
    const perIpBlocked = await enforceRateLimit(
      request,
      `tfa-ip:${ip}`,
      20,
      5 * 60_000
    );
    if (perIpBlocked) return perIpBlocked as unknown as NextResponse;

    // 1. Валидировать временный токен (5 минут TTL)
    const tempPayload = await verifyTfaLoginToken(tfaTempToken);
    if (!tempPayload || !tempPayload.userId) {
      return NextResponse.json(
        {
          error:
            "Недействительный или истёкший временный токен. Начните логин заново через POST /api/auth/login.",
        },
        { status: 401 }
      );
    }

    // 2. Загрузить пользователя
    const { data: user, error } = await supabaseAdmin
      .from("profiles")
      .select(
        `
        id, email, name, phone, account_type, city, bonus_balance,
        loyalty_level, is_blocked, deleted_at, two_factor_enabled, two_factor_secret,
        two_factor_backup_codes
      `
      )
      .eq("id", tempPayload.userId as string)
      .maybeSingle();

    if (error || !user) {
      return NextResponse.json(
        { error: "Пользователь не найден" },
        { status: 404 }
      );
    }

    if (!user.two_factor_enabled || !user.two_factor_secret) {
      return NextResponse.json(
        { error: "2FA не настроена для этого пользователя" },
        { status: 400 }
      );
    }

    if (user.deleted_at) {
      return NextResponse.json({ error: "Аккаунт удалён" }, { status: 403 });
    }

    if (user.is_blocked) {
      return NextResponse.json(
        { error: "Аккаунт заблокирован" },
        { status: 403 }
      );
    }

    // 3. Проверить код (TOTP или backup)
    let verified = false;
    let usedBackupCode: string | null = null;

    if (code) {
      // 6-значный TOTP-код
      if (!/^\d{6}$/.test(String(code))) {
        return NextResponse.json(
          { error: "Код должен быть 6 цифр" },
          { status: 400 }
        );
      }
      try {
        const secret = decryptSecret(user.two_factor_secret);
        verified = verifyTotp(code, secret);
      } catch (e: any) {
        console.error("[2fa/login-verify] decrypt error:", e?.message);
        return NextResponse.json(
          { error: "Ошибка расшифровки секрета. Обратитесь к администратору." },
          { status: 500 }
        );
      }
    } else if (backupCode) {
      // 8-символьный backup-код XXXX-XXXX
      const normalized = backupCode.toUpperCase().trim();
      if (!/^[A-F0-9]{4}-[A-F0-9]{4}$/.test(normalized)) {
        return NextResponse.json(
          { error: "Неверный формат backup-кода (XXXX-XXXX)" },
          { status: 400 }
        );
      }
      const hashes = (user.two_factor_backup_codes as string[]) || [];
      if (verifyBackupCode(normalized, hashes)) {
        verified = true;
        usedBackupCode = normalized;
      }
    }

    if (!verified) {
      return NextResponse.json(
        { error: "Неверный код. Проверьте время на устройстве или используйте backup-код." },
        { status: 401 }
      );
    }

    // 4. Если использован backup-код — атомарно списать его (RPC 0039).
    // pay4: прежний read-filter-write пускал два параллельных логина с одним
    // кодом (оба получали JWT). RPC с guard'ом в WHERE — выигрывает ровно один.
    let remainingBackupCodes = (user.two_factor_backup_codes as string[]) || [];
    if (usedBackupCode) {
      const usedHash = hashBackupCode(usedBackupCode);
      const { data: consumed, error: consumeErr } = await supabaseAdmin
        .rpc("consume_tfa_backup_code_v2", {
          p_user_id: user.id,
          p_code_hash: usedHash,
        })
        .single() as { data: unknown; error: (Error & { code?: string }) | null };

      if (consumeErr && consumeErr.code === "PGRST202") {
        // FAIL-CLOSED: RPC отсутствует (миграция 0039 не применена) —
        // НЕ выдаём токены небезопасным путём
        return NextResponse.json(
          {
            error:
              "2FA временно недоступна: не применена миграция БД (0039). Используйте TOTP-код или обратитесь в поддержку.",
          },
          { status: 503 }
        );
      }
      if (consumeErr) {
        console.error("[2fa/login-verify] backup-code consume failed:", consumeErr.message);
        return NextResponse.json(
          { error: "Ошибка проверки backup-кода. Попробуйте ещё раз." },
          { status: 500 }
        );
      }
      // PostgREST для scalar-RPC возвращает булево напрямую; поддерживаем
      // и обёрнутый в объект вид на случай адаптеров
      const consumedOk =
        typeof consumed === "boolean"
          ? consumed
          : Boolean((consumed as Record<string, unknown> | null)?.consume_tfa_backup_code_v2);
      if (!consumedOk) {
        // Код уже списан конкурентным логином
        return NextResponse.json(
          { error: "Backup-код недействителен или уже использован." },
          { status: 401 }
        );
      }
      remainingBackupCodes = remainingBackupCodes.filter((h) => h !== usedHash);

      if (remainingBackupCodes.length <= 2) {
        console.warn(`⚠️ Пользователь ${user.email} имеет только ${remainingBackupCodes.length} backup-кодов`);
      }
    }

    // 5. После успешного второго фактора восстановить GoTrue-сессию.
    // Токены находятся в challenge только в AES-GCM-шифротексте и имеют TTL 5 минут.
    if (!tempPayload.encryptedGoTrueSession) {
      return NextResponse.json({ error: "Сессия авторизации не связана с 2FA-проверкой. Начните вход заново." }, { status: 401 });
    }
    goTrueTokens = await decryptTfaGoTrueSession(tempPayload.encryptedGoTrueSession);
    if (!goTrueTokens) {
      return NextResponse.json({ error: "Не удалось восстановить защищённую сессию. Начните вход заново." }, { status: 401 });
    }

    const preflightClaimsPart = goTrueTokens.access_token.split(".")[1];
    const preflightClaims = preflightClaimsPart
      ? JSON.parse(Buffer.from(preflightClaimsPart, "base64url").toString("utf8")) as { session_id?: string }
      : {};
    if (!preflightClaims.session_id) {
      return NextResponse.json({ error: "GoTrue access token has no session_id claim" }, { status: 503 });
    }
    try {
      if (await isUserSessionActive(preflightClaims.session_id, user.id)) {
        // A prior successful request already consumed this challenge. Do not
        // revoke the session created by that request when a replay arrives.
        goTrueTokens = null;
        return NextResponse.json({ error: "2FA-проверка уже использована. Войдите заново." }, { status: 409 });
      }
    } catch (sessionLookupError) {
      console.error("[2fa/login-verify] challenge replay lookup failed:", sessionLookupError);
      goTrueTokens = null;
      return NextResponse.json({ error: "Не удалось проверить статус 2FA-сессии. Повторите попытку." }, { status: 503 });
    }

    const supabase = createSupabaseAuthProbeClient();
    const { data: restoredSession, error: restoreError } = await supabase.auth.setSession(goTrueTokens);
    if (restoreError || restoredSession.user?.id !== user.id || !restoredSession.session) {
      console.error("[2fa/login-verify] GoTrue session restore failed:", restoreError?.message || "session mismatch");
      return NextResponse.json({ error: "Сервис авторизации временно недоступен. Повторите вход." }, { status: 503, headers: { "Retry-After": "30" } });
    }

    // 6. Register the native GoTrue session after the second factor.
    const nativeAccessToken = restoredSession.session.access_token;
    const nativeRefreshToken = restoredSession.session.refresh_token;
    const claimsPart = nativeAccessToken.split(".")[1];
    const claims = JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8")) as { session_id?: string };
    if (!claims.session_id) {
      return NextResponse.json({ error: "GoTrue access token has no session_id claim" }, { status: 503 });
    }

    // Load active roles only after the native GoTrue session is restored.
    const roles = await getUserRoles(user.id);

    // Sanitize response
    const safeUser: SanitizedUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      roles,
      accountType: user.account_type,
      city: user.city,
      bonusBalance: Number(user.bonus_balance) || 0,
      loyaltyLevel: user.loyalty_level,
    };

    const verifyResponse = NextResponse.json({
      user: safeUser,
      accessToken: nativeAccessToken,
      ...(usedBackupCode && {
        warning: `Backup-код ${usedBackupCode} использован и удалён. Осталось backup-кодов: ${remainingBackupCodes.length}`,
      }),
    });
    // Cookie-сессия — единый контракт с /api/auth/login
    const finalResponse = await setSessionCookies(verifyResponse, request, { access_token: nativeAccessToken, refresh_token: nativeRefreshToken });
    const authMethod = tempPayload.authMethod === "password_recovery" ? "password_recovery" : "two_factor";
    if (authMethod === "password_recovery") {
      // The recovery flow reaches this point only after both email-link
      // verification and the second factor. Revoke prior app sessions now,
      // immediately before registering the new restricted recovery session.
      await revokeAllUserSessions(user.id, undefined, "password_recovery");
    }
    try {
      await createUserSession(user.id, request, authMethod, claims.session_id);
    } catch (sessionError) {
      // Two concurrent submissions can both pass the preflight lookup. If the
      // unique session row now exists, the other request owns the valid session;
      // never revoke its GoTrue tokens from this duplicate request.
      const alreadyRegistered = await isUserSessionActive(claims.session_id, user.id).catch(() => false);
      if (alreadyRegistered) {
        goTrueTokens = null;
        return NextResponse.json({ error: "2FA-проверка уже использована. Войдите заново." }, { status: 409 });
      }
      throw sessionError;
    }
    return finalResponse;
  } catch (error: any) {
    if (goTrueTokens) {
      await revokeUnregisteredGoTrueSession(goTrueTokens);
      goTrueTokens = null;
    }
    if (error?.message === NEW_DEVICE_LOGIN_BLOCKED) {
      return NextResponse.json({ error: "Вход с нового устройства заблокирован. Сначала завершите активный сеанс на прежнем устройстве." }, { status: 403 });
    }
    if (error?.message === SESSION_POLICY_UNAVAILABLE) {
      return NextResponse.json({ error: "Не удалось безопасно проверить активные устройства. Повторите попытку позже." }, { status: 503 });
    }
    console.error("POST /api/auth/2fa/login-verify error:", error?.message);
    return NextResponse.json(
      { error: "Внутренняя ошибка сервера" },
      { status: 500 }
    );
  }
}
