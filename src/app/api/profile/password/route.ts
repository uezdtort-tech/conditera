/**
 * PATCH /api/profile/password — смена пароля в Supabase Auth.
 *
 * Проверяем текущий пароль через изолированный GoTrue probe без выдачи
 * дополнительной браузерной сессии, затем обновляем пароль в Auth и
 * отзываем все остальные зарегистрированные устройства.
 */
import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { createSupabaseAuthProbeClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { revokeAllUserSessions } from "@/lib/session-registry";

export const runtime = "nodejs";

export async function PATCH(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) {
    return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const { oldPassword, newPassword } = body as { oldPassword?: unknown; newPassword?: unknown };

    if (typeof oldPassword !== "string" || typeof newPassword !== "string" || !oldPassword || !newPassword) {
      return NextResponse.json({ error: "Укажите старый и новый пароль" }, { status: 400 });
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      return NextResponse.json({ error: "Новый пароль должен содержать от 8 до 128 символов" }, { status: 400 });
    }
    if (oldPassword === newPassword) {
      return NextResponse.json({ error: "Новый пароль должен отличаться от старого" }, { status: 400 });
    }
    if (!user.email || !user.sessionId) {
      return NextResponse.json({ error: "Не удалось подтвердить текущую сессию" }, { status: 401 });
    }

    // Не создаём постоянную GoTrue-сессию и не перезаписываем cookie при проверке.
    const probe = createSupabaseAuthProbeClient();
    const { error: verifyError } = await probe.auth.signInWithPassword({
      email: user.email,
      password: oldPassword,
    });
    if (verifyError) {
      return NextResponse.json({ error: "Старый пароль неверен" }, { status: 403 });
    }
    const { error: probeSignOutError } = await probe.auth.signOut({ scope: "local" });
    if (probeSignOutError) {
      console.error("[profile/password] temporary GoTrue probe cleanup failed:", probeSignOutError.message);
      return NextResponse.json({ error: "Не удалось безопасно завершить проверочную сессию" }, { status: 503 });
    }

    const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(user.id, {
      password: newPassword,
    });
    if (updateError) {
      console.error("[profile/password] GoTrue update failed:", updateError.message);
      return NextResponse.json({ error: "Не удалось сменить пароль" }, { status: 503 });
    }

    // Текущая сессия сохраняется; все другие устройства теряют доступ через
    // session registry и restrictive RLS guard, даже если их JWT ещё не истёк.
    await revokeAllUserSessions(user.id, user.sessionId, "password_changed");
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("[profile/password] update failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Внутренняя ошибка при смене пароля" }, { status: 503 });
  }
}
