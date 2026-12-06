// Утилиты авторизации: проверка нативных GoTrue JWT, legacy password migration,
// bcrypt и короткоживущий 2FA challenge.
//
// Безопасность:
//   • JWT_SECRET обязателен для проверки GoTrue JWT и шифрования 2FA challenge.
//   • Conditera не выпускает собственные access/refresh JWT: ими управляет GoTrue.
//   • 2FA challenge живёт 5 минут; GoTrue tokens внутри него защищены AES-GCM.
//
// Type safety:
//   • Все публичные функции принимают и возвращают типизированные объекты.
//   • JwtPayload содержит только известные поля; дополнительные клеймы — через index.
import { jwtVerify, type JWTPayload } from "jose";
import bcrypt from "bcryptjs";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { isUserSessionActive } from "@/lib/session-registry";
import { SUPABASE_COOKIE_NAME } from "@/lib/supabase/url";
import { JWT_SECRET } from "./auth/secrets";

export interface JwtPayload extends JWTPayload {
  email?: string;
  name?: string;
  roles?: string[];
  accountType?: string;
  session_id?: string;
}

export interface AuthenticatedUser {
  /**
   * ID пользователя в БД. Поле названо userId (а не id) для обратной
   * совместимости с уже написанными API routes, которые читают
   * user.userId. При последующей миграции можно переименовать в id.
   */
  userId: string;
  id: string; // alias для userId — для новых routes
  name?: string;
  email: string;
  roles: string[];
  accountType: string;
  sessionId?: string;
}

interface UserRow {
  id: string;
  is_blocked: boolean | null;
  name: string | null;
  email: string | null;
  account_type: string | null;
  deleted_at: string | null;
}

interface SupabaseError {
  message: string;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(
  password: string,
  hash: string
): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/** Verify only native Supabase GoTrue access JWTs; legacy app-JWTs are not sessions. */
export async function verifyAccessToken(token: string): Promise<JwtPayload | null> {
  try {
    const { payload } = await jwtVerify(token, JWT_SECRET, {
      algorithms: ["HS256"],
      audience: "authenticated",
    });
    // Supabase Auth sessions always carry the stable session_id claim.
    // Requiring it here prevents old Conditera JWTs (userId/sid) from being
    // treated as access tokens by logout/session-management boundaries.
    if (
      typeof payload.sub !== "string" ||
      typeof payload.session_id !== "string" ||
      payload.role !== "authenticated"
    ) {
      return null;
    }
    return payload as unknown as JwtPayload;
  } catch {
    return null;
  }
}

/**
 * Извлечь только нативный GoTrue access token:
 *   1. Authorization: Bearer <token> — программные клиенты
 *   2. cookie sb-*-auth-token — стандартная Supabase SSR-сессия
 *      (поддержка chunked (.0/.1/...) и форматов base64/json)
 */
function extractTokenFromRequest(request: Request): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const cookieHeader = request.headers.get("cookie") || "";
  if (!cookieHeader) return null;

  // Парсер cookie-пар с аккуратным декодированием значения
  const pairs = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    let value = rawValue;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      // значение не URL-кодировано — используем как есть
    }
    pairs.set(name, value);
  }

  // Принимаем только cookie текущего Conditera Supabase project, включая chunks.
  const cookieName = SUPABASE_COOKIE_NAME;
  let raw = pairs.get(cookieName) || "";
  const chunks: string[] = [];
  for (let chunkIdx = 0; pairs.has(`${cookieName}.${chunkIdx}`); chunkIdx += 1) {
    chunks.push(pairs.get(`${cookieName}.${chunkIdx}`) || "");
  }
  if (chunks.length) raw = chunks.join("");
  if (!raw) return null;

  try {
    let jsonText = raw;
    if (jsonText.startsWith("base64-")) {
      jsonText = Buffer.from(jsonText.slice(7), "base64").toString("utf8");
    }
    const session = JSON.parse(jsonText) as { access_token?: string };
    return session?.access_token || null;
  } catch {
    return null;
  }
}

/**
 * Получить пользователя из запроса — ЕДИНЫЙ auth-контракт.
 *
 * Порядок источников токена:
 *   1. Authorization: Bearer <GoTrue access_token>
 *   2. cookie sb-*-auth-token (стандартная Supabase SSR-сессия)
 *
 * Возвращает null если:
 *   • ни один источник не дал валидный GoTrue access token
 *   • токен невалиден (verifyAccessToken вернул null)
 *   • профиль отсутствует/заблокирован или не удалось проверить БД
 *
 * Роли и атрибуты пользователя читаются из БД на каждом запросе, а не из
 * потенциально устаревших JWT claims. Изменение/отзыв роли применяется сразу.
 * Fail-closed: при любой ошибке чтения запрос отклоняется.
 */
export async function getUserFromRequest(request: Request): Promise<AuthenticatedUser | null> {
  const token = extractTokenFromRequest(request);
  if (!token) return null;
  const payload = await verifyAccessToken(token);
  // Принимаем только нативный GoTrue JWT: sub + session_id.
  // Legacy app-JWT (userId/sid) намеренно отклоняется — второго издателя токенов больше нет.
  const userId = (payload as { sub?: string } | null)?.sub;
  const sessionId = payload?.session_id;
  if (!payload || !userId || !sessionId) return null;

  try {
    if (!(await isUserSessionActive(sessionId, userId))) return null;
    const { data: sessionPolicy, error: sessionPolicyError } = await supabaseAdmin
      .from("user_sessions")
      .select("auth_method")
      .eq("id", sessionId)
      .eq("user_id", userId)
      .is("revoked_at", null)
      .maybeSingle();
    if (sessionPolicyError || !sessionPolicy) return null;
    const requestPath = new URL(request.url).pathname;
    if (
      sessionPolicy.auth_method === "password_recovery" &&
      !["/api/auth/password/update", "/api/auth/session", "/api/auth/logout"].includes(requestPath)
    ) {
      return null;
    }
  } catch (sessionError) {
    console.error("[auth] GoTrue session registry validation threw; rejecting request:", sessionError);
    return null;
  }

  try {
    const profileResult = await supabaseAdmin
      .from("profiles")
      .select("id, is_blocked, name, email, account_type, deleted_at")
      .eq("id", userId)
      .maybeSingle() as { data: UserRow | null; error: SupabaseError | null };

    if (profileResult.error) {
      console.error("[auth] profile validation failed; rejecting request:", profileResult.error.message);
      return null;
    }

    const profile = profileResult.data;
    if (!profile || profile.is_blocked === true || Boolean(profile.deleted_at)) {
      console.warn("[auth] profile missing, blocked or deleted; rejecting request:", userId);
      return null;
    }

    // JWT claims не являются источником актуальных полномочий: роли могли
    // быть отозваны или изменены после выдачи access token.
    const rolesResult = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("is_active", true);

    if (rolesResult.error) {
      console.error("[auth] role lookup failed; rejecting request:", rolesResult.error.message);
      return null;
    }

    const roles = (rolesResult.data || []).map((item: { role: string }) => item.role);
    return buildUserFromPayload(payload, profile, roles);
  } catch (err) {
    console.error(
      "[auth] authentication state lookup threw; rejecting request:",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

function buildUserFromPayload(
  payload: JwtPayload,
  profile: UserRow,
  roles: string[]
): AuthenticatedUser {
  const sub = (payload as { sub?: string }).sub;
  return {
    id: profile.id,
    userId: profile.id,
    email: profile.email || payload.email || "",
    name: profile.name || (typeof payload.name === "string" ? payload.name : undefined),
    roles,
    accountType: profile.account_type || payload.accountType || "",
    sessionId: payload.session_id,
  };
}

