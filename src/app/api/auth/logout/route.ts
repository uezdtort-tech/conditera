import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { clearSessionCookies, SESSION_COOKIE, REFRESH_COOKIE } from "@/lib/session-cookies";
import { verifyAccessToken } from "@/lib/auth";
import { revokeUserSession } from "@/lib/session-registry";

/** Завершает реальную GoTrue-сессию и отзывает её запись в реестре устройств. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "").trim();
  const accessToken = bearer || request.cookies.get(SESSION_COOKIE)?.value?.trim() || "";
  const refreshToken = request.cookies.get(REFRESH_COOKIE)?.value?.trim() || "";

  if (accessToken) {
    const payload = await verifyAccessToken(accessToken);
    const userId = payload?.userId || (payload as { sub?: string } | null)?.sub;
    const sessionId = payload?.sid || payload?.session_id;
    if (userId && sessionId) {
      const revoked = await revokeUserSession(sessionId, userId, "user_logout");
      if (!revoked) {
        return NextResponse.json({ error: "Не удалось завершить серверную сессию" }, { status: 503 });
      }
    }

    const url = process.env.SUPABASE_INTERNAL_URL?.trim() || process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
    if (url && anonKey && refreshToken) {
      try {
        const client = createClient(url, anonKey, {
          auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
        });
        const { error: sessionError } = await client.auth.setSession({
          access_token: accessToken,
          refresh_token: refreshToken,
        });
        if (!sessionError) {
          const { error } = await client.auth.signOut();
          if (error) console.error("[auth/logout] GoTrue signOut failed:", error.message);
        }
      } catch (error) {
        console.error("[auth/logout] GoTrue signOut failed:", error instanceof Error ? error.message : String(error));
      }
    }
  }

  const response = NextResponse.json({ ok: true });
  for (const { name } of request.cookies.getAll()) {
    if (name.startsWith("sb-")) response.cookies.delete(name);
  }
  response.cookies.delete("sb-access-token");
  response.cookies.delete("sb-refresh-token");
  return clearSessionCookies(response);
}
