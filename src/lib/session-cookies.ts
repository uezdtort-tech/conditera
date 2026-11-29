/**
 * Единый транспорт нативной Supabase GoTrue-сессии.
 * В браузере используется стандартная SSR cookie sb-conditera-auth-token;
 * Conditera не создаёт собственные access/refresh JWT и не хранит cd_session/cd_refresh.
 */
import type { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { resolveSupabaseServerUrl, SUPABASE_COOKIE_NAME } from "@/lib/supabase/url";

export interface GoTrueSessionTokens {
  access_token: string;
  refresh_token: string;
}

const isProd = process.env.NODE_ENV === "production";
const cookieOptions = {
  // Supabase browser SDK must read this cookie to support RLS, Storage and Realtime.
  sameSite: "lax" as const,
  secure: isProd,
  path: "/",
};

/** Установить GoTrue-сессию и записать её стандартной SSR-cookie в ответ. */
export async function setSessionCookies(
  response: NextResponse,
  request: NextRequest,
  tokens: GoTrueSessionTokens,
): Promise<NextResponse> {
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!anonKey) throw new Error("NEXT_PUBLIC_SUPABASE_ANON_KEY is required to persist GoTrue session");
  const supabase = createServerClient(resolveSupabaseServerUrl(), anonKey, {
    cookieOptions: { name: SUPABASE_COOKIE_NAME, ...cookieOptions },
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, { ...cookieOptions, ...options });
        }
      },
    },
  });
  const { data, error } = await supabase.auth.setSession(tokens);
  if (error || !data.session) {
    throw new Error("Не удалось сохранить нативную GoTrue-сессию: " + (error?.message || "session missing"));
  }
  // Удаляем старые app-JWT cookies при успешном переходе на GoTrue.
  response.cookies.set("cd_session", "", { ...cookieOptions, maxAge: 0 });
  response.cookies.set("cd_refresh", "", { ...cookieOptions, maxAge: 0 });
  return response;
}

/** Прочитать пару GoTrue-токенов из стандартной (в том числе chunked) SSR-cookie. */
export function getSessionTokensFromRequest(request: NextRequest): GoTrueSessionTokens | null {
  const cookies = request.cookies.getAll();
  const values = new Map(cookies.map(({ name, value }) => [name, value]));
  const base = values.get(SUPABASE_COOKIE_NAME);
  const hasChunks = values.has(`${SUPABASE_COOKIE_NAME}.0`);
  if (base === undefined && !hasChunks) return null;

  const chunks: string[] = [];
  for (let index = 0; values.has(`${SUPABASE_COOKIE_NAME}.${index}`); index += 1) {
    chunks.push(values.get(`${SUPABASE_COOKIE_NAME}.${index}`) || "");
  }
  let raw = chunks.length ? chunks.join("") : (base || "");
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Supabase cookie values may already be decoded by NextRequest.
  }
  try {
    if (raw.startsWith("base64-")) {
      raw = Buffer.from(raw.slice(7), "base64").toString("utf8");
    }
    const parsed = JSON.parse(raw) as Partial<GoTrueSessionTokens> | { currentSession?: Partial<GoTrueSessionTokens> };
    const session = "currentSession" in parsed && parsed.currentSession ? parsed.currentSession : parsed;
    if (typeof session.access_token !== "string" || typeof session.refresh_token !== "string") return null;
    return { access_token: session.access_token, refresh_token: session.refresh_token };
  } catch {
    return null;
  }
}

/** Очистить новую GoTrue-cookie, её chunks и старые cookies переходного периода. */
export function clearSessionCookies(response: NextResponse): NextResponse {
  for (const name of [
    SUPABASE_COOKIE_NAME,
    ...Array.from({ length: 10 }, (_, index) => `${SUPABASE_COOKIE_NAME}.${index}`),
    "cd_session",
    "cd_refresh",
  ]) {
    response.cookies.set(name, "", { ...cookieOptions, maxAge: 0 });
  }
  return response;
}
