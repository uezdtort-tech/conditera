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

    // Revoke other devices before changing credentials; keep only this verified session.
    const currentSessionId = user.sessionId;
    await revokeAllUserSessions(user.id, currentSessionId, "password_changed");

    const { error } = await supabaseAdmin.auth.admin.updateUserById(user.id, {
      password: parsed.data.newPassword,
    });
    if (error) {
      console.error("[auth/password/update] GoTrue update failed:", error.message);
      return NextResponse.json({ error: "Не удалось изменить пароль" }, { status: 400 });
    }

    return NextResponse.json({ ok: true, message: "Пароль успешно изменён" });
  } catch (error) {
    console.error("[auth/password/update] failed:", error);
    return NextResponse.json({ error: "Не удалось изменить пароль. Повторите попытку." }, { status: 503 });
  }
}
