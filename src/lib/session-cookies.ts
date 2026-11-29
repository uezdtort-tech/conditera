/**
 * Транспорт cookies для нативной Supabase GoTrue-сессии.
 *
 * cd_session содержит только access_token, выпущенный GoTrue.
 * cd_refresh содержит только refresh_token, выпущенный GoTrue.
 * Conditera не подписывает и не ротирует JWT в этом модуле.
 */
import type { NextResponse } from "next/server";

export const SESSION_COOKIE = "cd_session";
export const REFRESH_COOKIE = "cd_refresh";

const isProd = process.env.NODE_ENV === "production";

const baseOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: isProd,
  path: "/",
};

/** Установить обе сессионные cookie на ответ. */
export function setSessionCookies(
  response: NextResponse,
  tokens: { accessToken: string; refreshToken?: string | null }
): NextResponse {
  response.cookies.set(SESSION_COOKIE, tokens.accessToken, {
    ...baseOptions,
    maxAge: 60 * 60 * 24 * 7, // access token cookie lifetime; GoTrue controls JWT exp
  });
  if (tokens.refreshToken) {
    response.cookies.set(REFRESH_COOKIE, tokens.refreshToken, {
      ...baseOptions,
      maxAge: 60 * 60 * 24 * 30, // refresh token cookie lifetime
    });
  }
  return response;
}

/** Очистить сессионные cookie (logout). */
export function clearSessionCookies(response: NextResponse): NextResponse {
  response.cookies.set(SESSION_COOKIE, "", { ...baseOptions, maxAge: 0 });
  response.cookies.set(REFRESH_COOKIE, "", { ...baseOptions, maxAge: 0 });
  return response;
}
