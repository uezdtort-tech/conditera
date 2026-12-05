/**
 * url.ts — единая точка разрешения Supabase URL и имени session-cookie.
 *
 * Проблема, которую решает:
 *  - В sandbox/preview браузер пользователя НЕ может достучаться до
 *    http://localhost:3000 (это localhost самого пользователя, плюс CSP
 *    upgrade-insecure-requests превращает http в https). Поэтому браузерный
 *    клиент ходит по same-origin: /auth/v1/*, /rest/v1/*, /storage/v1/*
 *    проксируются через next.config.ts rewrites на локальный mini-kong (:8000).
 *  - Storage key GoTrue-сессии выводится из hostname URL
 *    (sb-<первый-label-hostname>-auth-token), поэтому браузер и сервер
 *    обязаны использовать ОДНО имя cookie — фиксируем через cookieOptions.name.
 *
 * Production server clients must use SUPABASE_INTERNAL_URL and never fall back
 * through public Caddy routes; NEXT_PUBLIC_SUPABASE_URL is browser-facing only.
 */

const LOCAL_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/;

export function isLocalSupabaseUrl(url: string | undefined): boolean {
  return !url || LOCAL_PATTERN.test(url);
}

/** URL для серверных клиентов (SSR/middleware/admin): internal Runtime in production, local fallback only in development. */
export function resolveSupabaseServerUrl(): string {
  // В Docker серверные запросы идут напрямую в Kong по внутренней сети,
  // браузерные — через публичный URL из NEXT_PUBLIC_SUPABASE_URL.
  const internalUrl = process.env.SUPABASE_INTERNAL_URL;
  if (internalUrl) return internalUrl.replace(/\/$/, "");
  if (process.env.NODE_ENV === "production") {
    throw new Error("[supabase-url] SUPABASE_INTERNAL_URL is required in production; public Caddy routes intentionally block direct browser Auth mutations.");
  }
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (envUrl && !LOCAL_PATTERN.test(envUrl)) return envUrl;
  return envUrl || "http://127.0.0.1:3000"; // локальный рантайм: /rest/v1 обслуживает сам Next.js
}

/**
 * URL для браузерного клиента: для локального стека — same-origin (прокси
 * через Next.js rewrites), иначе env (прод-домен Supabase/Kong).
 */
export function resolveSupabaseBrowserUrl(): string {
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (typeof window !== "undefined") {
    if (envUrl && !LOCAL_PATTERN.test(envUrl)) return envUrl;
    return window.location.origin;
  }
  // Client components are also evaluated during Next.js prerender/build.
  // Never resolve the server-only internal Kong URL here: this function is
  // specifically for the browser SDK, and build workers have no runtime
  // Docker network. Use the public URL embedded in the client bundle; the
  // local fallback is only a harmless construction-time value when a build
  // intentionally omits public Supabase configuration.
  return envUrl || "http://127.0.0.1:3000";
}

/**
 * Фиксированное имя session-cookie (storage key GoTrue). Одинаковое для
 * браузера и сервера — иначе getSession() на сервере не увидит cookie.
 */
export const SUPABASE_COOKIE_NAME = "sb-conditera-auth-token";
