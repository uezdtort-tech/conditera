/**
 * POST /api/profile/email — запрос смены email через Supabase GoTrue.
 *
 * GoTrue отправляет подтверждение согласно production mailer policy.
 * profiles.email обновляется DB-trigger только после фактического изменения
 * auth.users.email; приложение не меняет локальную копию самостоятельно.
 */
import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { createSupabaseAuthProbeClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) {
    return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { newEmail, password } = body as { newEmail?: string; password?: string };

    if (!newEmail || !password) {
      return NextResponse.json({ error: "Укажите новый email и текущий пароль" }, { status: 400 });
    }
    const normalizedEmail = newEmail.trim().toLowerCase();
    if (!EMAIL_RE.test(normalizedEmail)) {
      return NextResponse.json({ error: "Некорректный email" }, { status: 400 });
    }
    if (normalizedEmail === (user.email ?? "").toLowerCase()) {
      return NextResponse.json({ error: "Новый email совпадает с текущим" }, { status: 400 });
    }
    if (password.length > 128) {
      return NextResponse.json({ error: "Пароль слишком длинный" }, { status: 400 });
    }

    // Повторная аутентификация и смена email выполняются одним GoTrue-клиентом.
    // profiles.password_hash не используется и не является источником пароля.
    const supabase = createSupabaseAuthProbeClient();
    const { data: signedIn, error: signInError } = await supabase.auth.signInWithPassword({
      email: user.email,
      password,
    });
    if (signInError || !signedIn.user || signedIn.user.id !== user.id || !signedIn.session) {
      return NextResponse.json({ error: "Текущий пароль неверен" }, { status: 403 });
    }

    const { data: updated, error: updateError } = await supabase.auth.updateUser({
      email: normalizedEmail,
    });
    // Не оставляем временную повторную GoTrue-сессию, созданную для re-auth.
    const { error: probeSignOutError } = await supabase.auth.signOut({ scope: "local" });
    if (probeSignOutError) {
      console.error("[profile/email] temporary GoTrue re-auth session cleanup failed:", probeSignOutError.message);
    }
    if (updateError || updated.user?.id !== user.id) {
      const detail = updateError?.message || "GoTrue user mismatch";
      console.error("[profile/email] GoTrue email change request failed:", detail);
      if (/already|exists|registered|not available/i.test(detail)) {
        return NextResponse.json({ error: "Этот email уже используется" }, { status: 409 });
      }
      return NextResponse.json(
        { error: "Не удалось запросить смену email. Проверьте настройки почтового сервиса и повторите попытку." },
        { status: 503, headers: { "Retry-After": "30" } },
      );
    }

    return NextResponse.json({
      success: true,
      pendingConfirmation: true,
      pendingEmail: normalizedEmail,
      message: "GoTrue отправил запрос подтверждения. Новый email станет основным после подтверждения.",
    }, { status: 202 });
  } catch (error) {
    console.error("[profile/email] exception:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Внутренняя ошибка" }, { status: 500 });
  }
}
