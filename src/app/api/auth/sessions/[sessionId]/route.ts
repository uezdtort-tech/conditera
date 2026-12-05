import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getUserFromRequest, verifyAccessToken } from "@/lib/auth";
import { getSessionTokensFromRequest } from "@/lib/session-cookies";
import { isUserSessionActive, revokeAllUserSessions } from "@/lib/session-registry";
import { resolveSupabaseServerUrl } from "@/lib/supabase/url";

export const runtime = "nodejs";

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> },
): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Требуется авторизация" }, { status: 401 });

  const bearerToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  const storedTokens = getSessionTokensFromRequest(request);
  const token = bearerToken || storedTokens?.access_token;
  const payload = token ? await verifyAccessToken(token) : null;
  const userId = (payload as { sub?: string } | null)?.sub;
  if (!payload?.session_id || userId !== user.id) {
    return NextResponse.json({ error: "Активная сессия не подтверждена" }, { status: 401 });
  }

  const { sessionId } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) {
    return NextResponse.json({ error: "Некорректный идентификатор сессии" }, { status: 400 });
  }
  if (sessionId === payload.session_id) {
    return NextResponse.json({ error: "Текущий сеанс завершается через выход из аккаунта" }, { status: 409 });
  }

  if (!(await isUserSessionActive(sessionId, user.id))) {
    return NextResponse.json({ error: "Сеанс не найден или уже завершён" }, { status: 404 });
  }

  // GoTrue exposes revocation of all *other* sessions, not a single arbitrary
  // session ID. The product enforces one active device, so revoke all other
  // native refresh-token families and mirror that result in the app registry.
  const refreshToken = storedTokens?.refresh_token;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!token || !refreshToken || !anonKey) {
    return NextResponse.json({ error: "Не удалось подтвердить GoTrue-сессию для отзыва" }, { status: 503 });
  }
  try {
    const client = createClient(resolveSupabaseServerUrl(), anonKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });
    const { error: setSessionError } = await client.auth.setSession({
      access_token: token,
      refresh_token: refreshToken,
    });
    if (setSessionError) {
      return NextResponse.json({ error: "Не удалось восстановить GoTrue-сессию для отзыва" }, { status: 503 });
    }
    const { error: signOutError } = await client.auth.signOut({ scope: "others" });
    if (signOutError) {
      console.error("[auth/sessions] GoTrue revoke others failed:", signOutError.message);
      return NextResponse.json({ error: "GoTrue не подтвердил завершение остальных устройств" }, { status: 503 });
    }
    await revokeAllUserSessions(user.id, payload.session_id, "user_revoked_session");
  } catch (revokeError) {
    console.error("[auth/sessions] native session revocation failed:", revokeError);
    return NextResponse.json({ error: "Не удалось завершить остальные устройства" }, { status: 503 });
  }

  return NextResponse.json({
    ok: true,
    revoked: sessionId,
    scope: "others",
    message: "Все остальные сеансы завершены",
  });
}
