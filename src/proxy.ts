/**
 * Next.js middleware — security headers + CSRF enforcement (cryptographic).
 *
 * CSRF protection: double-submit cookie pattern с timing-safe comparison.
 *  1. Клиент получает CSRF-токен через GET /api/csrf-token (token в JSON body
 *     И в httpOnly+SameSite=Lax+Secure cookie `csrf_token`).
 *  2. На state-changing запросах (POST/PUT/PATCH/DELETE) клиент отправляет
 *     token в header `x-csrf-token`.
 *  3. Middleware сравнивает header vs cookie через `crypto.timingSafeEqual`.
 *     Если не совпадают — 403 Forbidden.
 *
 * Endpoints без CSRF (webhook'и от внешних сервисов): см. CSRF_EXEMPT_PATHS.
 * Такие endpoints должны проверять подпись/HMAC/IP-allowlist самостоятельно.
 *
 * Документация: https://owasp.org/www-community/attacks/csrf
 *
 * ВАЖНО: middleware работает в Edge Runtime — нельзя использовать node:crypto.
 * Используем TextEncoder для конвертации в bytes и ручной constant-time comparison.
 */
import { NextResponse, NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { SUPABASE_COOKIE_NAME } from "@/lib/supabase/url";
import {
  UPLOAD_GUARD_PATHS,
  canUploadToPath,
} from "@/lib/upload-role-guard";


// Список путей, для которых CSRF-проверка пропускается.
// Это endpoints куда стучатся внешние сервисы (YooKassa, n8n, SimpleX, cron).
// Эти endpoints должны валидировать webhook signature / API key / IP allowlist
// самостоятельно в своей реализации.
const CSRF_EXEMPT_PATHS = [
  // Password login, registration and 2FA verification are CSRF-protected because
  // they establish browser sessions. Supabase refresh remains native SDK traffic.
  // Supabase GoTrue protocol endpoints handle their own token/refresh semantics;
  // browser refresh uses the native SDK and cannot attach Conditera's CSRF header.
  "/auth/v1/",
  "/api/auth/refresh",
  "/api/auth/oauth",
  "/api/csrf-token",
  "/api/payment/webhook",
  "/api/simplex/incoming",
  "/api/webhooks/n8n",
  "/api/webhooks/", // все вебхуки
  "/api/cron/",
  "/api/health",
  // DEPLOY-01 §3: телеметрия клиентских ошибок (error boundary срабатывает
  // и при сломанном app — CSRF-токен недоступен). Компенсирующие контроли
  // в роуте: rate-limit по IP, лимит размера, строгая валидация, маскирование,
  // НЕТ стека/cookies/заголовков в сохраняемых данных.
  "/api/diagnostics/client-errors",
  "/api/telegram/webhook", // Telegram Bot API отправляет POST без CSRF
  "/api/email/inbound",    // Mailgun/SendGrid отправляют POST без CSRF
];

// Точное совпадение + только безопасные методы (GET/HEAD): раньше exempt
// "/api/search" через startsWith освобождал от CSRF и POST /api/search/reindex
// (переиндексация поискового индекса — опасная мутация).
const CSRF_EXEMPT_EXACT_GET = new Set(["/api/search"]);

/**
 * Роли из нативной GoTrue-cookie (HS256, jose —
 * edge-safe; СЕРВЕРНЫЕ модули с node-only зависимостями типа bcryptjs не
 * импортируем). Возвращает null, если токена нет/невалиден — это
 * «не аутентифицирован» для гварда загрузок.
 */
async function getSessionRoles(request: NextRequest): Promise<string[] | null> {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  let token = bearer || "";
  if (!token) {
    const cookieValues = new Map(request.cookies.getAll().map(({ name, value }) => [name, value]));
    const base = cookieValues.get(SUPABASE_COOKIE_NAME);
    const hasChunks = cookieValues.has(`${SUPABASE_COOKIE_NAME}.0`);
    if (base === undefined && !hasChunks) return null;
    const chunks: string[] = [];
    for (let index = 0; cookieValues.has(`${SUPABASE_COOKIE_NAME}.${index}`); index += 1) {
      chunks.push(cookieValues.get(`${SUPABASE_COOKIE_NAME}.${index}`) || "");
    }
    let raw = chunks.length ? chunks.join("") : (base || "");
    try {
      raw = decodeURIComponent(raw);
      if (raw.startsWith("base64-")) {
        let encoded = raw.slice(7).replace(/-/g, "+").replace(/_/g, "/");
        encoded += "=".repeat((4 - encoded.length % 4) % 4);
        const binary = atob(encoded);
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        raw = new TextDecoder().decode(bytes);
      }
      const session = JSON.parse(raw) as { access_token?: string };
      token = typeof session.access_token === "string" ? session.access_token : "";
    } catch {
      return null;
    }
  }
  if (!token) return null;

  const secret = process.env.JWT_SECRET?.trim();
  const supabaseUrl = process.env.SUPABASE_INTERNAL_URL?.trim() || process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!secret || !supabaseUrl || !serviceKey) return null;

  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ["HS256"],
    });
    const userId = typeof payload.sub === "string" ? payload.sub : "";
    const sessionId = typeof payload.session_id === "string" ? payload.session_id : "";
    if (!userId || !sessionId) return null;

    // The Edge proxy cannot import the Node-only admin client. Use the
    // service-role REST boundary to enforce the same GoTrue session registry
    // and current profile/role state before allowing protected uploads.
    const headers = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      Accept: "application/json",
    };
    const activeQuery = new URLSearchParams({
      select: "id",
      id: `eq.${sessionId}`,
      user_id: `eq.${userId}`,
      revoked_at: "is.null",
      expires_at: `gt.${new Date().toISOString()}`,
      limit: "1",
    });
    const activeResponse = await fetch(`${supabaseUrl}/rest/v1/user_sessions?${activeQuery}`, {
      headers,
      cache: "no-store",
    });
    if (!activeResponse.ok) return null;
    const activeRows = await activeResponse.json() as Array<{ id: string }>;
    if (!Array.isArray(activeRows) || activeRows.length !== 1) return null;

    const profileQuery = new URLSearchParams({
      select: "id,is_blocked,deleted_at",
      id: `eq.${userId}`,
      limit: "1",
    });
    const profileResponse = await fetch(`${supabaseUrl}/rest/v1/profiles?${profileQuery}`, {
      headers,
      cache: "no-store",
    });
    if (!profileResponse.ok) return null;
    const profiles = await profileResponse.json() as Array<{ id: string; is_blocked: boolean | null; deleted_at: string | null }>;
    if (!Array.isArray(profiles) || profiles.length !== 1 || profiles[0].is_blocked || profiles[0].deleted_at) return null;

    const rolesQuery = new URLSearchParams({
      select: "role",
      user_id: `eq.${userId}`,
      is_active: "eq.true",
    });
    const rolesResponse = await fetch(`${supabaseUrl}/rest/v1/user_roles?${rolesQuery}`, {
      headers,
      cache: "no-store",
    });
    if (!rolesResponse.ok) return null;
    const roleRows = await rolesResponse.json() as Array<{ role: string }>;
    if (!Array.isArray(roleRows)) return null;
    return roleRows.map((row) => row.role).filter((role): role is string => typeof role === "string");
  } catch {
    return null;
  }
}

/**
 * ZV33-8d FIX B (D2): ролевой гвард POST /api/upload и /api/services/upload.
 * Реализован В MIDDLEWARE, потому что оба upload-роута — защищённые файлы
 * (red-line, src/lib/redline-paths.test.ts) и менять их нельзя. Матч — ТОЧНЫЕ
 * пути (роуты без вложенных сегментов); matcher в config покрывает /api/*.
 *   • нет/битый GoTrue cookie → 401 {"error":"UNAUTHORIZED"};
 *   • роли без права → 403 {"error":"FORBIDDEN"}
 *     (политика по путям — см. upload-role-guard.ts: services/upload — только
 *     менеджер-роли; /api/upload — + CUSTOMER: фото отзывов/тикетов).
 * Аутентифицированные запросы идут дальше по конвейеру (CSRF и т.д.).
 */
async function enforceUploadRoleGuard(
  request: NextRequest,
  pathname: string
): Promise<NextResponse | null> {
  if (request.method !== "POST") return null;
  if (!(UPLOAD_GUARD_PATHS as readonly string[]).includes(pathname)) return null;

  const roles = await getSessionRoles(request);
  if (!roles) {
    return NextResponse.json(
      { error: "UNAUTHORIZED", message: "Требуется аутентификация" },
      { status: 401 }
    );
  }
  if (!canUploadToPath(roles, pathname)) {
    return NextResponse.json(
      { error: "FORBIDDEN", message: "Недостаточно прав для загрузки файлов" },
      { status: 403 }
    );
  }
  return null;
}

function isCsrfExempt(pathname: string, method: string): boolean {
  if (CSRF_EXEMPT_EXACT_GET.has(pathname)) {
    return method === "GET" || method === "HEAD";
  }
  return CSRF_EXEMPT_PATHS.some((p) => pathname.startsWith(p));
}

/**
 * Constant-time comparison двух строк (защита от timing attack).
 * Edge Runtime compatible — без node:crypto, только TextEncoder.
 * Если длины разные — всё равно проходим по всем байтам, чтобы не давать
 * подсказку по времени выполнения.
 */
function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);

  // Если длины разные — проделываем фиктивную работу
  // (сравниваем строку саму с собой, чтобы потратить одинаковое время)
  if (bufA.length !== bufB.length) {
    let _result = 0;
    for (let i = 0; i < bufA.length; i++) {
      _result |= bufA[i] ^ bufA[i];
    }
    return false;
  }

  // Constant-time XOR comparison
  let result = 0;
  for (let i = 0; i < bufA.length; i++) {
    result |= bufA[i] ^ bufB[i];
  }
  return result === 0;
}

const ALLOWED_FRAME_ANCESTORS = [
  "'self'",
  "https://*.space-z.ai",
  "https://space-z.ai",
  "http://localhost:*",
];

export async function middleware(request: NextRequest) {
  return proxy(request);
}

// Next.js 16+ rename: `middleware` → `proxy` (function name in file is irrelevant,
// only the FILE NAME `proxy.ts` matters). We keep `middleware` alias for tests.
export async function proxy(request: NextRequest) {
  const { method, nextUrl } = request;
  const pathname = nextUrl.pathname;

  // Пропускаем статические файлы
  if (
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/favicon") ||
    pathname.match(/\.(png|jpg|jpeg|gif|svg|webp|ico|woff|woff2|ttf|otf|css|js|map)$/)
  ) {
    return NextResponse.next();
  }

  // === Correlation id (DEPLOY-01 §3): сквозной идентификатор запроса ===
  // Берём существующий x-request-id (LB/CDN) или генерируем UUID.
  // Пробрасываем в downstream-роуты (capture.requestIdFrom читает его)
  // и возвращаем клиенту — ответ можно сопоставить с app_error_events.
  const requestId = request.headers.get("x-request-id") || crypto.randomUUID();

  // === ZV33-8d FIX B (D2): ролевой гвард загрузок (до CSRF/сессии —
  // чистые 401/403 по ролям, см. enforceUploadRoleGuard) ===
  const uploadGuardResponse = await enforceUploadRoleGuard(request, pathname);
  if (uploadGuardResponse) {
    uploadGuardResponse.headers.set("x-request-id", requestId);
    return uploadGuardResponse;
  }

  const headersWithId = new Headers(request.headers);
  headersWithId.set("x-request-id", requestId);
  const requestWithId = new NextRequest(request.nextUrl, {
    method: request.method,
    headers: headersWithId,
    body: request.body,
    duplex: "half",
  });

  // === Supabase session update (v2.0) ===
  // Refresh access token если истёк, сохраняет в cookies
  const { updateSession } = await import("@/lib/supabase/middleware");
  const response = await updateSession(requestWithId);
  response.headers.set("x-request-id", requestId);

  // === CSRF enforcement (cryptographic, double-submit cookie) ===
  // CSRF нужен только для cookie-аутентификации: браузер автоматически
  // прикладывает такие credentials к cross-site запросам. Анонимный запрос
  // должен дойти до route handler и получить штатный 401, а Bearer-клиенты
  // используют явный Authorization header и не подвержены CSRF.
  const hasBearerAuth =
    request.headers.get("authorization")?.toLowerCase().startsWith("bearer ") ?? false;
  const hasSupabaseCookieAuth = request.cookies
    .getAll()
    .some(({ name, value }) => /^sb-[A-Za-z0-9_-]+-auth-token(?:\.\d+)?$/.test(name) && Boolean(value));
  const requiresCsrf = hasSupabaseCookieAuth && !hasBearerAuth;

  if (
    pathname.startsWith("/api/") &&
    ["POST", "PUT", "PATCH", "DELETE"].includes(method) &&
    requiresCsrf &&
    !isCsrfExempt(pathname, method)
  ) {
    const headerToken = request.headers.get("x-csrf-token");
    const cookieToken = request.cookies.get("csrf_token")?.value;

    if (!headerToken || !cookieToken) {
      return NextResponse.json(
        {
          error: "CSRF-токен отсутствует. Получите токен через GET /api/csrf-token и отправьте в header 'x-csrf-token'.",
        },
        { status: 403, headers: { "x-request-id": requestId } }
      );
    }

    // Cryptographic comparison (timing-safe)
    if (!timingSafeEqual(headerToken, cookieToken)) {
      return NextResponse.json(
        { error: "Неверный CSRF-токен. Обновите страницу и попробуйте снова." },
        { status: 403, headers: { "x-request-id": requestId } }
      );
    }
  }

  // === Security headers ===
  response.headers.set("X-Content-Type-Options", "nosniff");
  // SAMEORIGIN разрешает встраивание в iframe (нужно для preview-платформы)
  response.headers.set("X-Frame-Options", "SAMEORIGIN");
  // X-XSS-Protection устарел, но оставляем для старых браузеров
  response.headers.set("X-XSS-Protection", "1; mode=block");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");

  // Permissions-Policy — отключаем всё лишнее
  response.headers.set(
    "Permissions-Policy",
    "geolocation=(), microphone=(), camera=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=(), interest-cohort=()"
  );

  // HSTS — только для HTTPS (на localhost мешает dev)
  if (nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https") {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains; preload"
    );
  }

  // Cross-Origin Policies — изолируем от других страниц
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");

  // CSP — с разрешением iframe для preview-платформы
  if (!pathname.startsWith("/api/")) {
    response.headers.set(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://yookassa.ru https://*.yoomoney.ru",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "img-src 'self' data: blob: http://localhost:8000 http://127.0.0.1:8000 https: https://images.unsplash.com https://i.pravatar.cc",
        "media-src 'self' data: blob:",
        // localhost:8000 — self-hosted Supabase (GoTrue/Storage) для браузерных запросов
        "connect-src 'self' http://localhost:8000 http://127.0.0.1:8000 https: wss: ws:",
        "frame-src 'self' https://www.google.com",
        `frame-ancestors ${ALLOWED_FRAME_ANCESTORS.join(" ")}`,
        "form-action 'self' https://yookassa.ru https://*.yoomoney.ru",
        "base-uri 'self'",
        "object-src 'none'",
        "upgrade-insecure-requests",
      ].join("; ")
    );
  } else {
    // Для API — строгий CSP
    response.headers.set(
      "Content-Security-Policy",
      `default-src 'none'; frame-ancestors ${ALLOWED_FRAME_ANCESTORS.join(" ")}`
    );
  }

  // Cache-Control для sensitive endpoints
  if (
    pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/api/payment/") ||
    pathname.startsWith("/api/profile/") ||
    pathname.startsWith("/api/admin/")
  ) {
    response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    response.headers.set("Pragma", "no-cache");
  }

  return response;
}

export const config = {
  // Пропускаем static assets — middleware работает только на динамических путях
  matcher: ["/((?!_next/static|_next/image|favicon.ico|sw.js|manifest).*)"],
};
