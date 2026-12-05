import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { clearSessionCookies, getSessionTokensFromRequest } from "@/lib/session-cookies";
import { verifyAccessToken } from "@/lib/auth";
import { revokeUserSession } from "@/lib/session-registry";
import { resolveSupabaseServerUrl } from "@/lib/supabase/url";

/** Завершает текущую GoTrue-сессию и подтверждённо отзывает её запись в реестре устройств. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "").trim();
  const storedTokens = getSessionTokensFromRequest(request);
  const accessToken = bearer || storedTokens?.access_token || "";
  const refreshToken = storedTokens?.refresh_token || "";

  if (accessToken) {
    const payload = await verifyAccessToken(accessToken);
    const rawUserId = payload?.userId || (payload as { sub?: unknown } | null)?.sub;
    const rawSessionId = payload?.session_id;
    const userId = typeof rawUserId === "string" ? rawUserId : null;
    const sessionId = typeof rawSessionId === "string" ? rawSessionId : null;

    if (userId && sessionId) {
      const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
      if (!refreshToken || !anonKey) {
        return NextResponse.json(
          { error: "Не удалось подтвердить GoTrue refresh token для выхода. Повторите попытку." },
          { status: 503 }
        );
      }

      try {
        const client = createClient(resolveSupabaseServerUrl(), anonKey, {
          auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
        });
        const { error: restoreError } = await client.auth.setSession({
          access_token: accessToken,
          refresh_token: refreshToken,
        });
        if (restoreError) {
          console.error("[auth/logout] GoTrue session restore failed:", restoreError.message);
          return NextResponse.json({ error: "GoTrue-сессия не подтверждена; выход не завершён" }, { status: 503 });
        }
        const { error: signOutError } = await client.auth.signOut({ scope: "local" });
        if (signOutError) {
          console.error("[auth/logout] GoTrue signOut failed:", signOutError.message);
          return NextResponse.json({ error: "GoTrue не подтвердил завершение сессии" }, { status: 503 });
        }
      } catch (error) {
        console.error("[auth/logout] GoTrue signOut failed:", error instanceof Error ? error.message : String(error));
        return NextResponse.json({ error: "Не удалось завершить GoTrue-сессию" }, { status: 503 });
      }

      const revoked = await revokeUserSession(sessionId, userId, "user_logout");
      if (!revoked) {
        return NextResponse.json(
          { error: "GoTrue-сессия завершена, но запись реестра не обновлена. Обратитесь в поддержку." },
          { status: 503 }
        );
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
