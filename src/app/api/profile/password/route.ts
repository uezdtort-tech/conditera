/**
 * PATCH /api/profile/password — смена пароля в единственном источнике Supabase GoTrue.
 *
 * Тело: { oldPassword, newPassword }. Старый пароль проверяется через GoTrue,
 * новый записывается через GoTrue Admin API после подтверждения личности.
 * Legacy profiles.password_hash очищается после успешного обновления.
 */
import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest, verifyAccessToken } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { createSupabaseAuthProbeClient } from "@/lib/supabase/server";
import { getSessionTokensFromRequest, clearSessionCookies } from "@/lib/session-cookies";
import { revokeAllUserSessions } from "@/lib/session-registry";

export const runtime = "nodejs";

export async function PATCH(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) {
    return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Некорректный JSON" }, { status: 400 });
  }

  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Ожидается объект со старым и новым паролем" }, { status: 400 });
    }
    const payload = body as Record<string, unknown>;
    const oldPassword = payload.oldPassword;
    const newPassword = payload.newPassword;

    if (typeof oldPassword !== "string" || typeof newPassword !== "string" || !oldPassword || !newPassword) {
      return NextResponse.json({ error: "Укажите старый и новый пароль" }, { status: 400 });
    }
    if (oldPassword.length > 128) {
      return NextResponse.json({ error: "Старый пароль слишком длинный" }, { status: 400 });
    }
    if (newPassword.length < 8) {
      return NextResponse.json({ error: "Новый пароль должен быть не менее 8 символов" }, { status: 400 });
    }
    if (newPassword.length > 128) {
      return NextResponse.json({ error: "Новый пароль слишком длинный (макс. 128 символов)" }, { status: 400 });
    }
    if (oldPassword === newPassword) {
      return NextResponse.json({ error: "Новый пароль должен отличаться от старого" }, { status: 400 });
    }

    const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
    const storedTokens = getSessionTokensFromRequest(request);
    const accessToken = bearer || storedTokens?.access_token || "";
    const currentPayload = accessToken ? await verifyAccessToken(accessToken) : null;
    const currentSessionId = currentPayload?.session_id;
    if (!currentSessionId || currentPayload?.sub !== user.id) {
      return NextResponse.json({ error: "Не удалось определить текущую GoTrue-сессию" }, { status: 503 });
    }

    // Подтверждаем старый пароль именно в GoTrue; profiles.password_hash не является
    // источником аутентификации и не используется для проверки смены пароля.
    const probe = createSupabaseAuthProbeClient();
    const { data: verified, error: verifyError } = await probe.auth.signInWithPassword({
      email: user.email,
      password: oldPassword,
    });
    if (verifyError || !verified.user || verified.user.id !== user.id || !verified.session) {
      return NextResponse.json({ error: "Старый пароль неверен" }, { status: 403 });
    }

    const { error: probeSignOutError } = await probe.auth.signOut({ scope: "local" });
    if (probeSignOutError) {
      console.error("[profile/password] temporary GoTrue probe cleanup failed:", probeSignOutError.message);
      return NextResponse.json({ error: "Не удалось безопасно завершить проверочную сессию" }, { status: 503 });
    }

    const { data: updatedUser, error: updateError } = await supabaseAdmin.auth.admin.updateUserById(
      user.id,
      { password: newPassword },
    );
    if (updateError || updatedUser.user?.id !== user.id) {
      console.error("[profile/password] GoTrue password update failed:", updateError?.message || "user mismatch");
      return NextResponse.json(
        { error: "Не удалось изменить пароль в Supabase Auth. Повторите попытку позже." },
        { status: 503, headers: { "Retry-After": "30" } },
      );
    }

    // Удаляем остаточный legacy hash, чтобы будущие входы проходили только через GoTrue.
    const { error: cleanupError } = await supabaseAdmin
      .from("profiles")
      .update({ password_hash: null })
      .eq("id", user.id);
    if (cleanupError) {
      console.error("[profile/password] legacy password hash cleanup failed:", cleanupError.message);
      return NextResponse.json(
        { error: "Пароль изменён, но очистка устаревших данных не завершена. Повторите операцию позже." },
        { status: 503 },
      );
    }

    // Смена пароля — граница безопасности: отзываем все GoTrue-сессии,
    // включая текущую, затем закрываем весь реестр устройств Conditera.
    const { error: signOutError } = await supabaseAdmin.auth.admin.signOut(accessToken, "global");
    try {
      await revokeAllUserSessions(user.id, undefined, "password_changed");
    } catch (revokeError) {
      console.error("[profile/password] device session revocation failed:", revokeError);
      return clearSessionCookies(NextResponse.json(
        { error: "Пароль изменён, но не удалось завершить все сессии. Войдите заново после проверки безопасности." },
        { status: 503 },
      ));
    }
    if (signOutError) {
      console.error("[profile/password] GoTrue global signOut failed:", signOutError.message);
      return clearSessionCookies(NextResponse.json(
        { error: "Пароль изменён, но GoTrue не подтвердил отзыв всех сессий. Повторите вход позже." },
        { status: 503 },
      ));
    }

    return clearSessionCookies(NextResponse.json({
      success: true,
      authProvider: "supabase-gotrue",
      reauthRequired: true,
    }));
  } catch (error) {
    console.error("[profile/password] exception:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Внутренняя ошибка" }, { status: 500 });
  }
}
