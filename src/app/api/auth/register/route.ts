/**
 * POST /api/auth/register — регистрация нового пользователя.
 *
 * Логика (15 шагов):
 *   1. Anti-fraud: не более 3 регистраций в час с IP (защита от mass-register)
 *   2. Валидация: email, password (≥8), name, phone — обязательные
 *   3. Проверка уникальности email в profiles
 *   4. Проверка уникальности телефона в profiles (по полю phone)
 *   5. Проверка чёрного списка (email + phone) в blacklist таблице
 *   6. Проверка организации через DaData (если accountType=legal и есть ИНН)
 *   7. Создание пользователя исключительно через Supabase Auth (GoTrue).
 *      При любой недоступности GoTrue регистрация завершается отказом 503:
 *      прямые INSERT в auth.users и обход Auth запрещены.
 *   8. Создание записи профиля и назначение ролей.
 *   9. Создание referral записи (реферальный код из имени + id)
 *  10. Фиксация referral и согласий.
 *  11. Возврат needsConfirmation без app-JWT/cd_session:
 *      парольная регистрация не должна обходить подтверждение GoTrue.
 *  12. Яндекс Метрика, Telegram и welcome email (non-blocking)
 *
 * Anti-fraud: 3 регистрации в час с IP (через @/lib/anti-fraud)
 *
 * Пароли хранятся и проверяются исключительно Supabase Auth (GoTrue).
 *
 * Соответствует таблицам:
 *  - profiles (создание записи пользователя)
 *  - blacklist (проверка чёрного списка email/phone)
 *  - referrals (создание реферального кода)
 *  - auth.users (создание в Supabase Auth)
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { resolveSupabaseServerUrl } from "@/lib/supabase/url";
import { safeJsonBody } from "@/lib/http-helpers";

export const runtime = "nodejs";

const MIN_PASSWORD_LENGTH = 8;
const FRAUD_ACTION = "register";

interface RegisterRequestBody {
  email: string;
  password: string;
  name: string;
  phone: string;
  role?: string;
  accountType?: "individual" | "legal";
  legalInfo?: {
    type?: string;
    inn?: string;
    ogrn?: string;
    companyName?: string;
  } | null;
  consentPd?: boolean;
  consentTerms?: boolean;
  consentOffer?: boolean;
  consentMarketing?: boolean;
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
 * POST /api/auth/register — зарегистрировать нового пользователя.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    // 1. Anti-fraud: не более 3 регистраций в час с IP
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

    const { data: body, error: parseErr } = await safeJsonBody<RegisterRequestBody>(request);
    if (parseErr || !body) {
      return NextResponse.json(
        { error: "Невалидный JSON в теле запроса" },
        { status: 400 }
      );
    }
    const {
      email,
      password,
      name,
      phone,
      role = "CUSTOMER",
      accountType = "individual",
      legalInfo,
      consentPd,
      consentTerms,
      consentOffer,
      consentMarketing = false,
    } = body;

    // Keep the first DaData result and persist it after the profile is created;
    // do not spend a second API request or create duplicate verification rows.
    let registrationVerification: import("@/lib/dadata").VerificationResult | null = null;

    // 1.5. Валидация роли — только разрешённые для саморегистрации.
    // Нормализация: trim + uppercase — регистр/пробелы не влияют на обработку.
    // Недопустимое значение — явный отказ (400), а не тихий даунгрейд в CUSTOMER.
    const ALLOWED_SELF_REGISTER_ROLES = [
      "CUSTOMER", "CONFECTIONER", "STUDIO", "SUPPLIER", "WHOLESALER",
      "COURIER", "VENUE_OWNER", "ANIMATOR_AGENCY", "RECREATION_CENTER",
      "KIDS_CLUB", "FOOD_SERVICE", "EVENT_ORGANIZER", "PICKUP_POINT",
      "BLOGGER", "TASTER", "NUTRITIONIST", "COPYWRITER",
      "CORPORATE_CLIENT", "FRANCHISEE",
    ] as const;
    // Роли, доступные только по приглашению администратора
    const ADMIN_ASSIGNED_ROLES = ["ADMIN", "SUPER_ADMIN", "MODERATOR", "SUPPORT", "QUALITY_INSPECTOR", "CERTIFICATION_AGENT", "GUEST"];
    const roleInput = String(role ?? "CUSTOMER").trim().toUpperCase();
    if (!(ALLOWED_SELF_REGISTER_ROLES as readonly string[]).includes(roleInput)) {
      if (ADMIN_ASSIGNED_ROLES.includes(roleInput)) {
        return NextResponse.json(
          { error: `Роль "${roleInput}" назначается только администратором после регистрации` },
          { status: 403 }
        );
      }
      return NextResponse.json(
        {
          error: `Недопустимая роль "${roleInput}"`,
          allowedRoles: ALLOWED_SELF_REGISTER_ROLES,
        },
        { status: 400 }
      );
    }
    const finalRole = roleInput;

    // 2. Валидация
    if (!email || !password || !name || !phone) {
      return NextResponse.json(
        { error: "Заполните все обязательные поля: email, password, name, phone" },
        { status: 400 }
      );
    }
    if (typeof email !== "string" || typeof password !== "string") {
      return NextResponse.json(
        { error: "email и password должны быть строками" },
        { status: 400 }
      );
    }
    if (consentPd !== true || consentTerms !== true || consentOffer !== true) {
      return NextResponse.json(
        { error: "Необходимо отдельно дать согласие на обработку персональных данных и принять условия платформы" },
        { status: 400 }
      );
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return NextResponse.json(
        { error: `Пароль должен быть не менее ${MIN_PASSWORD_LENGTH} символов` },
        { status: 400 }
      );
    }

    // Формат email — до обращений к БД/GoTrue: иначе невалидный email доходит
    // до auth.users (GoTrue отклонит — в лучшем случае 500 «Ошибка при
    // создании профиля», в худшем — мусорная строка через fallback).
    // Практичный RFC-приближённый паттерн: local@domain.tld, без пробелов,
    // TLD ≥ 2 символа. Не претендует на полную RFC 5322 — отсекает мусор.
    const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
    if (!EMAIL_RE.test(email.trim())) {
      return NextResponse.json(
        { error: "Некорректный формат email" },
        { status: 400 }
      );
    }

    const emailLower = email.toLowerCase().trim();

    // 3. Проверка уникальности email
    const { data: existingUser } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("email", emailLower)
      .maybeSingle();
    if (existingUser) {
      return NextResponse.json(
        { error: "Email уже зарегистрирован" },
        { status: 409 }
      );
    }

    // 4. Проверка уникальности телефона
    const { data: existingPhone } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("phone", phone)
      .maybeSingle();
    if (existingPhone) {
      return NextResponse.json(
        { error: "Телефон уже зарегистрирован" },
        { status: 409 }
      );
    }

    // 5. Проверка чёрного списка
    const [emailBl, phoneBl] = await Promise.all([
      supabaseAdmin
        .from("blacklist")
        .select("reason")
        .eq("scope", "email")
        .eq("value", emailLower)
        .eq("status", "active")
        .maybeSingle(),
      supabaseAdmin
        .from("blacklist")
        .select("reason")
        .eq("scope", "phone")
        .eq("value", phone)
        .eq("status", "active")
        .maybeSingle(),
    ]);

    if (emailBl.data) {
      return NextResponse.json(
        { error: `Email в чёрном списке: ${emailBl.data.reason}` },
        { status: 403 }
      );
    }
    if (phoneBl.data) {
      return NextResponse.json(
        { error: `Телефон в чёрном списке: ${phoneBl.data.reason}` },
        { status: 403 }
      );
    }

    // 6. Проверка организации через DaData (если legal)
    if (accountType === "legal" && legalInfo?.inn) {
      try {
        const { verifyOrganization, verifyLegalInfoMatches, recordVerification } = await import("@/lib/dadata");
        const verifyResult = await verifyOrganization(legalInfo.inn);
        const isSelfEmployed = legalInfo.type === "SELF_EMPLOYED";
        registrationVerification = isSelfEmployed
          ? {
              ...verifyResult,
              success: false,
              status: "UNKNOWN",
              isAllowed: false,
              reason: "DaData не подтверждает статус НПД. Требуется отдельная проверка статуса самозанятого через ФНС.",
            }
          : verifyResult;

        if (!isSelfEmployed && verifyResult.normalized) {
          const match = verifyLegalInfoMatches(
            {
              inn: legalInfo.inn,
              ogrn: legalInfo.ogrn,
              companyName: legalInfo.companyName || "",
            },
            verifyResult.normalized
          );
          if (!match.matches) {
            return NextResponse.json(
              {
                error: "Данные организации не совпадают с ЕГРЮЛ/ЕГРИП",
                mismatches: match.mismatches,
              },
              { status: 400 }
            );
          }
        }

        if (!verifyResult.isAllowed && verifyResult.status !== "UNKNOWN") {
          await recordVerification(verifyResult, { trigger: "REGISTRATION" });
          return NextResponse.json(
            {
              error: `Регистрация отклонена: ${verifyResult.reason}`,
              status: verifyResult.status,
              inn: legalInfo.inn,
            },
            { status: 403 }
          );
        }
      } catch (e: any) {
        console.warn("[register] DaData verification failed (non-blocking):", e?.message);
      }
    }

    // 7. Создание пользователя в Supabase Auth
    const origin = new URL(request.url).origin;
    const confirmationRedirect = new URL("/auth/callback", origin);
    confirmationRedirect.searchParams.set("flow", "signup");
    confirmationRedirect.searchParams.set("returnTo", "/dashboard");

    // generateLink creates an unconfirmed GoTrue user and returns a one-time
    // token hash. The link is completed by our server callback, which registers
    // the resulting GoTrue session before the user reaches the application.
    const { data: authData, error: authErr } = await supabaseAdmin.auth.admin.generateLink({
      type: "signup",
      email: emailLower,
      password,
      options: {
        redirectTo: confirmationRedirect.toString(),
        data: { name, phone, role: finalRole, accountType },
      },
    });

    // === Разбор ошибки GoTrue: что обходить fallback'ом, что — нет ===
    // Случай: email уже есть в auth.users, но отсутствует в profiles
    // (например, профиль удалён вручную). Раньше это проваливалось в
    // fallback: стаб auth.users бился по UNIQUE(email), profiles upsert
    // бился по FK — бесполезный 500 «Ошибка при создании профиля».
    // Теперь — честный 409. Дубликаты невозможны на уровне БД:
    // profiles.email UNIQUE, profiles.id → FK auth.users(id),
    // auth.users.email UNIQUE.
    const authErrStatus = (authErr as { status?: number } | null)?.status;
    const authErrCode = (authErr as { code?: string } | null)?.code;
    const authErrMessage = authErr?.message || "";
    const emailTakenInGoTrue =
      authErrCode === "user_already_exists" ||
      (authErrStatus === 422 && /already registered/i.test(authErrMessage));

    if (emailTakenInGoTrue) {
      console.warn(
        "[register] GoTrue reports email already registered (no profile row):",
        emailLower
      );
      return NextResponse.json(
        { error: "Email уже зарегистрирован" },
        { status: 409 }
      );
    }

    if (authErr || !authData?.user?.id) {
      // GoTrue — единственный допустимый создатель auth.users. Нельзя
      // обходить его прямым SQL: такая строка не имеет корректного пароля,
      // auth-событий и гарантированного жизненного цикла сессии.
      console.error("[register] Supabase Auth generateLink failed:", authErrMessage || "user id missing");
      return NextResponse.json(
        { error: "Сервис регистрации временно недоступен. Повторите попытку позже." },
        { status: 503, headers: { "Retry-After": "30" } }
      );
    }

    const userId = authData.user.id;
    const confirmationToken = authData.properties?.hashed_token;
    if (!confirmationToken) {
      console.error("[register] GoTrue did not return a confirmation token");
      await supabaseAdmin.auth.admin.deleteUser(userId);
      return NextResponse.json(
        { error: "Не удалось подготовить ссылку подтверждения. Повторите попытку позже." },
        { status: 503, headers: { "Retry-After": "30" } }
      );
    }
    const confirmationUrl = new URL("/auth/callback", origin);
    confirmationUrl.searchParams.set("flow", "signup");
    confirmationUrl.searchParams.set("type", "signup");
    confirmationUrl.searchParams.set("token_hash", confirmationToken);
    confirmationUrl.searchParams.set("returnTo", "/dashboard");

    // 8. Создание профиля. Пароль проверяется GoTrue; profiles.password_hash
    // больше не создаётся для новых учётных записей.
    const { data: profile, error: profileErr } = await supabaseAdmin
      .from("profiles")
      .upsert({
        id: userId,
        email: emailLower,
        name,
        phone,
        account_type: accountType,
        legal_info: legalInfo ?? null,
        loyalty_level: "BRONZE",
        bonus_balance: 0,
        is_blocked: false,
        is_verified: false,
      }, { onConflict: "id" })
      .select("id, email, name, phone, account_type, city, bonus_balance, loyalty_level")
      .single();

    if (profileErr) {
      console.error("[register] profiles insert error:", profileErr.message);
      // Если создали в Auth, но не создали в profiles — откатываем Auth
      if (authData?.user?.id) {
        await supabaseAdmin.auth.admin.deleteUser(authData.user.id);
      }
      return NextResponse.json(
        { error: "Ошибка при создании профиля", details: profileErr.message },
        { status: 500 }
      );
    }

    // 9. Создание записи о ролях пользователя.
    // UPSERT по (user_id, role): триггер мог уже создать CUSTOMER — тогда
    // просто обновляем is_active, без уникального конфликта.
    // При сбое — полная компенсация (auth.users + profiles), чтобы не оставлять
    // частично созданного пользователя без роли: JWT выпишется из finalRole,
    // но user_roles — источник истины для role-guards.
    const { error: roleErr } = await supabaseAdmin
      .from("user_roles")
      .upsert(
        {
          user_id: userId,
          role: finalRole,
          is_active: true,
          assigned_by: userId,
          assigned_at: new Date().toISOString(),
        },
        { onConflict: "user_id,role" }
      );
    if (roleErr) {
      console.error("[register] user_roles insert error:", roleErr.message);
      if (authData?.user?.id) {
        await supabaseAdmin.auth.admin.deleteUser(authData.user.id);
      }
      await supabaseAdmin.from("profiles").delete().eq("id", userId);
      return NextResponse.json(
        { error: "Ошибка при назначении роли", details: roleErr.message },
        { status: 500 }
      );
    }

    // 9.5. Фиксация отдельных согласий (152-ФЗ): ПД и условия обязательны,
    // рекламные сообщения — только при отдельном добровольном opt-in.
    const forwardedFor = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    const consentIp = (forwardedFor || request.headers.get("x-real-ip") || "").slice(0, 64) || null;
    const consentAgent = request.headers.get("user-agent")?.slice(0, 512) || null;
    const consentEvents = [
      {
        user_id: userId,
        event_type: "grant",
        consent_type: "personal_data",
        document_version: process.env.LEGAL_PRIVACY_VERSION || "2026-11-18.1",
        source: "password_registration",
        ip_address: consentIp,
        user_agent: consentAgent,
      },
      {
        user_id: userId,
        event_type: "grant",
        consent_type: "terms",
        document_version: process.env.LEGAL_TERMS_VERSION || "2026-11-18.1",
        source: "password_registration",
        ip_address: consentIp,
        user_agent: consentAgent,
      },
      {
        user_id: userId,
        event_type: "grant",
        consent_type: "offer",
        document_version: process.env.LEGAL_OFFER_VERSION || "2026-11-18.1",
        source: "password_registration",
        ip_address: consentIp,
        user_agent: consentAgent,
      },
    ];
    if (consentMarketing === true) {
      consentEvents.push({
        user_id: userId,
        event_type: "grant",
        consent_type: "marketing",
        document_version: process.env.LEGAL_MARKETING_VERSION || "2026-11-18.1",
        source: "password_registration",
        ip_address: consentIp,
        user_agent: consentAgent,
      });
    }
    const { error: consentErr } = await supabaseAdmin.from("user_consent_events").insert(consentEvents);
    if (consentErr) {
      console.error("[register] consent journal insert error:", consentErr.message);
      if (authData?.user?.id) {
        await supabaseAdmin.auth.admin.deleteUser(authData.user.id);
      } else if (authErr) {
        try {
          const { getPool } = await import("@/lib/postgrest/pool");
          await getPool().query("DELETE FROM auth.users WHERE id = $1", [userId]);
        } catch (cleanupError) {
          console.error("[register] local auth rollback failed:", cleanupError);
        }
      }
      await supabaseAdmin.from("user_roles").delete().eq("user_id", userId);
      await supabaseAdmin.from("profiles").delete().eq("id", userId);
      return NextResponse.json(
        { error: "Не удалось зафиксировать согласия. Регистрация не завершена." },
        { status: 500 }
      );
    }

    // 10. Создание referral записи
    const referralCode = `${name.toUpperCase().slice(0, 4)}-${userId.slice(-6).toUpperCase()}`;
    const { error: referralErr } = await supabaseAdmin.from("referrals").insert({
      id: crypto.randomUUID(),
      userId,
      referralCode,
    });
    if (referralErr) {
      // Referral attribution is non-blocking for account creation, but the
      // schema error must remain visible instead of silently losing the code.
      console.warn("[register] referral create failed (non-blocking):", referralErr.message);
    }

    // 11. Записать успешную верификацию (если legal)
    if (accountType === "legal" && legalInfo?.inn && registrationVerification) {
      try {
        const { recordVerification } = await import("@/lib/dadata");
        await recordVerification(registrationVerification, {
          userId,
          trigger: "REGISTRATION",
        });
      } catch (e: any) {
        console.warn("[register] post-create verification log failed:", e?.message);
      }
    }

    // 12. Пользователь создан в GoTrue, но до подтверждения email не получает
    // прикладную сессию. После подтверждения /auth/callback зарегистрирует
    // нативную GoTrue-сессию в user_sessions.
    const safeUser: SanitizedUser = {
      id: userId,
      email: emailLower,
      name,
      phone,
      roles: [finalRole],
      accountType,
      city: profile?.city || null,
      bonusBalance: profile?.bonus_balance || 0,
      loyaltyLevel: profile?.loyalty_level || "BRONZE",
    };

    // 14. Яндекс Метрика: server-side трекинг регистрации (non-blocking)
    import("@/lib/yandex-metrika")
      .then(({ trackEventServer }) =>
        trackEventServer("user_registered", {
          user_id: userId,
          role: finalRole,
          city: safeUser.city,
        }).catch(() => {})
      )
      .catch(() => {});

    // 15. Telegram уведомление о новом пользователе (non-blocking)
    import("@/lib/telegram-bot")
      .then(({ sendToChannel }) =>
        sendToChannel(
          `👤 <b>Новая регистрация</b>\n\n<b>Имя:</b> ${name}\n<b>Email:</b> ${emailLower}\n<b>Роль:</b> ${finalRole}`
        ).catch(() => {})
      )
      .catch(() => {});

    // 16. Production requires email confirmation. The isolated CI GoTrue
    // instance may auto-confirm accounts; in that case verify the confirmation
    // in GoTrue and skip only the external SMTP delivery. No app session is
    // created here: the E2E buyer must still sign in through the normal route.
    const authHost = (() => {
      try {
        return new URL(resolveSupabaseServerUrl()).hostname;
      } catch {
        return "";
      }
    })();
    const localE2EAutoConfirm =
      process.env.CI === "true" &&
      process.env.E2E_EMAIL_AUTOCONFIRM === "true" &&
      ["127.0.0.1", "localhost", "::1"].includes(authHost);
    let autoConfirmedInE2E = false;
    if (localE2EAutoConfirm) {
      // GoTrue's generateLink(type=signup) does not consistently apply
      // GOTRUE_MAILER_AUTOCONFIRM to admin-generated links. In this strictly
      // isolated loopback CI mode, explicitly confirm through GoTrue's Admin
      // API; never write auth.users directly and never enable this in prod.
      const { error: confirmError } =
        await supabaseAdmin.auth.admin.updateUserById(userId, {
          email_confirm: true,
        });
      const { data: confirmedData, error: confirmedError } =
        await supabaseAdmin.auth.admin.getUserById(userId);
      autoConfirmedInE2E =
        !confirmError &&
        !confirmedError &&
        Boolean(confirmedData.user?.email_confirmed_at);
      if (!autoConfirmedInE2E) {
        console.warn(
          "[register] CI auto-confirm failed:",
          confirmError?.message || confirmedError?.message || "email_confirmed_at is empty"
        );
      }
    }

    if (!autoConfirmedInE2E) {
      // If SMTP fails, compensate account creation so the user can retry
      // instead of leaving an unconfirmable auth.users row.
      const { sendTemplateEmail } = await import("@/lib/email");
      const confirmationEmail = await sendTemplateEmail("email_confirmation", {
        to: emailLower,
        toName: name,
        params: {
          name,
          email: emailLower,
          confirmationUrl: confirmationUrl.toString(),
        },
      });
      if (!confirmationEmail.success) {
        console.error("[register] confirmation email delivery failed:", confirmationEmail.error);
        await supabaseAdmin.auth.admin.deleteUser(userId);
        await supabaseAdmin.from("referrals").delete().eq("userId", userId);
        await supabaseAdmin.from("user_consent_events").delete().eq("user_id", userId);
        await supabaseAdmin.from("user_roles").delete().eq("user_id", userId);
        await supabaseAdmin.from("profiles").delete().eq("id", userId);
        return NextResponse.json(
          { error: "Не удалось отправить письмо подтверждения. Регистрация отменена; попробуйте позже." },
          { status: 503, headers: { "Retry-After": "30" } }
        );
      }
    }

    // 201 Created — REST-контракт создания ресурса (E2E integration-auth-flow
    // ожидает именно 201; 200 ошибочно сигнализировал «обычный ответ»).
    return NextResponse.json(
      {
        user: safeUser,
        needsConfirmation: !autoConfirmedInE2E,
        message: autoConfirmedInE2E
          ? "Учетная запись подтверждена тестовым GoTrue. Войдите, чтобы продолжить."
          : "Письмо подтверждения отправлено. Перейдите по ссылке, чтобы завершить регистрацию.",
      },
      { status: 201 }
    );
  } catch (error: any) {
    console.error("Register error:", error?.message);
    return NextResponse.json(
      { error: "Внутренняя ошибка сервера", detail: error?.message },
      { status: 500 }
    );
  }
}
