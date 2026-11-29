// JWT + bcrypt утилиты для авторизации.
//
// Безопасность:
//   • JWT_SECRET берётся из env и обязателен для проверки GoTrue JWT;
//     в production отсутствие/заглушка → процесс не стартует; в dev — dev-fallback
//     с предупреждением.
//   • Все токены подписаны HS256.
//   • Собственные access/refresh JWT отключены в production; GoTrue управляет сроками и ротацией.
//   • 2FA temp token: 5m, отдельный секрет.
//
// Type safety:
//   • Все публичные функции принимают и возвращают типизированные объекты.
//   • JwtPayload содержит только известные поля; дополнительные клеймы — через index.
import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import bcrypt from "bcryptjs";
import { webcrypto } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { isUserSessionActive } from "@/lib/session-registry";

// === КРИТИЧНО: секреты fail-closed ===
//
// Production: отсутствие секрета или заглушка (CHANGE_ME/fallback-/dev-/dev_)
// → процесс отказывается стартовать (throw на module load).
//   Исключение — фаза сборки (NEXT_PHASE=phase-production-build, `next build`):
//   во время пререндера секреты могут быть недоступны, поэтому там — placeholder
//   + warning; runtime всё равно потребует реальное значение.
// Development: dev-значение с явным предупреждением.
function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  const normalized = value.toLowerCase();
  const valueBytes = new TextEncoder().encode(value).length;
  const isStub =
    !value ||
    /^(change_me|fallback-|dev[-_]|stub[-_]|build-placeholder|placeholder|example|dummy|your_|test[-_])/i.test(value);
  const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";

  if (process.env.NODE_ENV === "production" && (isStub || valueBytes < 32)) {
    if (isBuildPhase) {
      console.warn(
        `[auth] ${name} отсутствует/недействителен на этапе production-сборки; ` +
          "используется временный ключ только для build. Runtime потребует настоящий секрет."
      );
      return `build-placeholder-${name}-${"0".repeat(24)}`;
    }
    throw new Error(
      `[auth] ${name} отсутствует, слишком короткий или содержит заглушку в production. ` +
        "Отказ запуска. Задайте независимый секрет длиной не менее 32 символов."
    );
  }

  if (isStub || valueBytes < 32) {
    console.warn(`[auth] ${name} не задана или слишком короткая — используется dev-значение. НЕ для production!`);
    return `dev-${name}-${"0".repeat(32)}`;
  }
  if (/^dev[-_]/.test(normalized)) {
    console.warn(`[auth] ${name} использует development-only значение; не переносить в production.`);
  }
  return value;
}

// JWT_SECRET нужен только для проверки GoTrue JWT в self-hosted Supabase.
// JWT_REFRESH_SECRET оставлен необязательным для изолированных legacy-тестов;
// production refresh выполняется исключительно GoTrue.
const jwtSecretValue = getRequiredEnv("JWT_SECRET");
const JWT_SECRET = new TextEncoder().encode(jwtSecretValue);
const jwtRefreshSecretValue = process.env.JWT_REFRESH_SECRET?.trim() || "";
if (jwtRefreshSecretValue && jwtRefreshSecretValue === jwtSecretValue) {
  throw new Error("[auth] Legacy JWT_REFRESH_SECRET must not equal JWT_SECRET.");
}
const JWT_REFRESH_SECRET = jwtRefreshSecretValue
  ? new TextEncoder().encode(jwtRefreshSecretValue)
  : null;

export interface JwtPayload extends JWTPayload {
  userId: string;
  // email/roles/accountType — optional, потому что 2FA temp token может
  // содержать только userId (минимальный payload).
  // Полные access/refresh tokens включают все поля.
  email?: string;
  // name — display-name профиля (использует /api/auth/session для UI)
  name?: string;
  roles?: string[];
  accountType?: string;
  /** Legacy claim retained only for source compatibility; never accepted by getUserFromRequest. */
  sid?: string;
  session_id?: string;
  jti?: string;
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

/** @deprecated Production app-JWT issuance is disabled; GoTrue is the sole token issuer. */
export async function createAccessToken(payload: JwtPayload): Promise<string> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("[auth] App JWT issuance is disabled in production; issue sessions through Supabase GoTrue.");
  }
  // Supabase PostgREST/RLS reads the standard JWT claims (sub + role), while
  // application routes retain the backwards-compatible userId/roles claims.
  // Both layers therefore authenticate the same identity from one token.
  const claims = {
    ...payload,
    sub: payload.userId,
    aud: "authenticated",
    role: "authenticated",
  };
  return new SignJWT(claims as unknown as JWTPayload)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.userId)
    .setAudience("authenticated")
    .setIssuedAt()
    .setExpirationTime(process.env.JWT_EXPIRES_IN || "7d")
    .sign(JWT_SECRET);
}

/** @deprecated Production app refresh-JWT issuance is disabled; GoTrue owns refresh rotation. */
export async function createRefreshToken(payload: JwtPayload): Promise<string> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("[auth] App refresh JWT issuance is disabled in production; refresh through Supabase GoTrue.");
  }
  if (!JWT_REFRESH_SECRET) throw new Error("[auth] Legacy refresh signing secret is not configured.");
  return new SignJWT(payload as unknown as JWTPayload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(process.env.JWT_REFRESH_EXPIRES_IN || "30d")
    .sign(JWT_REFRESH_SECRET);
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

export async function verifyRefreshToken(token: string): Promise<JwtPayload | null> {
  if (process.env.NODE_ENV === "production" || !JWT_REFRESH_SECRET) return null;
  try {
    const { payload } = await jwtVerify(token, JWT_REFRESH_SECRET);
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

  // Supabase SSR-сессия: находить как базовую cookie, так и cookie только из chunks.
  for (const [name] of pairs) {
    const match = name.match(/^(sb-[A-Za-z0-9_-]+-auth-token)(?:\.\d+)?$/);
    if (!match) continue;
    const cookieName = match[1];
    let raw = pairs.get(cookieName) || "";
    const chunks: string[] = [];
    for (let chunkIdx = 0; pairs.has(`${cookieName}.${chunkIdx}`); chunkIdx += 1) {
      chunks.push(pairs.get(`${cookieName}.${chunkIdx}`) || "");
    }
    if (chunks.length) raw = chunks.join("");
    if (!raw) continue;

    try {
      let jsonText = raw;
      if (jsonText.startsWith("base64-")) {
        jsonText = Buffer.from(jsonText.slice(7), "base64").toString("utf8");
      }
      const session = JSON.parse(jsonText) as { access_token?: string };
      if (session?.access_token) return session.access_token;
    } catch {
      // Не JSON/не session-cookie — пробуем следующую cookie.
    }
  }

  return null;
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
  };
}

// =========================================================
// 2FA: короткоживущий временный токен для stage-2 логина.
// Используется между /api/auth/login (пароль верный, но 2FA нужен)
// и /api/auth/2fa/login-verify (ввод кода). Срок жизни — 5 минут.
// =========================================================
const TFA_TEMP_SECRET = new TextEncoder().encode(
  getRequiredEnv("JWT_SECRET") + "-tfa-temp"
);

export interface TfaTempPayload extends JWTPayload {
  userId: string;
  email: string;
  roles: string[];
  accountType: string;
  tfa_pending: true;
  encryptedGoTrueSession: string;
}

interface GoTrueSessionTokens { access_token: string; refresh_token: string; }

const TFA_SESSION_KEY_PROMISE = webcrypto.subtle.digest(
  "SHA-256", new TextEncoder().encode(jwtSecretValue + "-tfa-session-encryption-v1")
).then((digest) => webcrypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]));

async function encryptGoTrueSession(session: GoTrueSessionTokens): Promise<string> {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const key = await TFA_SESSION_KEY_PROMISE;
  const plaintext = new TextEncoder().encode(JSON.stringify(session));
  const ciphertext = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return Buffer.from(iv).toString("base64url") + "." + Buffer.from(ciphertext).toString("base64url");
}

export async function decryptTfaGoTrueSession(value: string): Promise<GoTrueSessionTokens | null> {
  try {
    const [ivPart, ciphertextPart, extra] = value.split(".");
    if (!ivPart || !ciphertextPart || extra) return null;
    const key = await TFA_SESSION_KEY_PROMISE;
    const plaintext = await webcrypto.subtle.decrypt(
      { name: "AES-GCM", iv: Buffer.from(ivPart, "base64url") },
      key,
      Buffer.from(ciphertextPart, "base64url")
    );
    const parsed = JSON.parse(new TextDecoder().decode(plaintext));
    if (typeof parsed.access_token !== "string" || typeof parsed.refresh_token !== "string") return null;
    return { access_token: parsed.access_token, refresh_token: parsed.refresh_token };
  } catch {
    return null;
  }
}

export async function createTfaLoginToken(payload: {
  userId: string;
  email: string;
  roles: string[];
  accountType: string;
  goTrueSession: GoTrueSessionTokens;
}): Promise<string> {
  const encryptedGoTrueSession = await encryptGoTrueSession(payload.goTrueSession);
  const { goTrueSession: _session, ...claims } = payload;
  return new SignJWT({ ...claims, encryptedGoTrueSession, tfa_pending: true } as unknown as JWTPayload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("5m") // короткий срок — 5 минут на ввод кода
    .sign(TFA_TEMP_SECRET);
}

export async function verifyTfaLoginToken(token: string): Promise<TfaTempPayload | null> {
  try {
    const { payload } = await jwtVerify(token, TFA_TEMP_SECRET);
    const typed = payload as unknown as TfaTempPayload;
    if (!typed.tfa_pending) return null;
    return typed;
  } catch {
    return null;
  }
}
