import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserFromRequest } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { revokeAllUserSessions } from "@/lib/session-registry";

export const runtime = "nodejs";

const schema = z.object({
  newPassword: z.string().min(8).max(128),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const user = await getUserFromRequest(request);
    if (!user) {
      return NextResponse.json({ error: "Сессия недействительна или завершена" }, { status: 401 });
    }

    const parsed = schema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: "Пароль должен содержать от 8 до 128 символов" }, { status: 400 });
    }

    // This endpoint is the email-recovery completion step, not a general
    // password-change API. A normal active session must not change credentials
    // without re-authentication/current-password verification.
    const currentSessionId = user.sessionId;
    if (!currentSessionId) {
      return NextResponse.json({ error: "Не удалось подтвердить сессию восстановления" }, { status: 401 });
    }
    const { data: currentSession, error: sessionError } = await supabaseAdmin
      .from("user_sessions")
      .select("auth_method")
      .eq("id", currentSessionId)
      .eq("user_id", user.id)
      .is("revoked_at", null)
      .maybeSingle();
    if (sessionError || currentSession?.auth_method !== "password_recovery") {
      return NextResponse.json({ error: "Смена пароля доступна только по действующей ссылке восстановления" }, { status: 403 });
    }

    // Revoke any other device, keep this one-time recovery session until the
    // password is changed, then downgrade it so the recovery link cannot be reused.
    await revokeAllUserSessions(user.id, currentSessionId, "password_changed");

    const { error } = await supabaseAdmin.auth.admin.updateUserById(user.id, {
      password: parsed.data.newPassword,
    });
    if (error) {
      console.error("[auth/password/update] GoTrue update failed:", error.message);
      return NextResponse.json({ error: "Не удалось изменить пароль" }, { status: 400 });
    }

    const { error: sessionUpdateError } = await supabaseAdmin
      .from("user_sessions")
      .update({ auth_method: "password" })
      .eq("id", currentSessionId)
      .eq("user_id", user.id)
      .is("revoked_at", null);
    if (sessionUpdateError) {
      console.error("[auth/password/update] recovery session finalization failed:", sessionUpdateError.message);
      await supabaseAdmin.from("user_sessions")
        .update({ revoked_at: new Date().toISOString(), revoked_reason: "password_recovery_finalization_failed" })
        .eq("id", currentSessionId)
        .eq("user_id", user.id)
        .is("revoked_at", null);
      return NextResponse.json({ error: "Пароль изменён, но сессию восстановления пришлось завершить. Войдите заново." }, { status: 503 });
    }

    return NextResponse.json({ ok: true, message: "Пароль успешно изменён" });
  } catch (error) {
    console.error("[auth/password/update] failed:", error);
    return NextResponse.json({ error: "Не удалось изменить пароль. Повторите попытку." }, { status: 503 });
  }
}
