import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAuthProbeClient } from "@/lib/supabase/server";
import { checkFraudLimit, getClientIP } from "@/lib/anti-fraud";

export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await request.json().catch(() => ({})) as { email?: unknown };
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "Укажите корректный email" }, { status: 400 });
    }

    const limit = await checkFraudLimit("login", getClientIP(request));
    if (!limit.allowed) {
      return NextResponse.json({ error: "Слишком много попыток. Попробуйте позже." }, { status: 429 });
    }

    const origin = new URL(request.url).origin;
    const redirectTo = new URL("/auth/callback", origin);
    redirectTo.searchParams.set("flow", "recovery");
    redirectTo.searchParams.set("returnTo", "/auth/reset-password");

    const auth = createSupabaseAuthProbeClient();
    const { error } = await auth.auth.resetPasswordForEmail(email, {
      redirectTo: redirectTo.toString(),
    });
    if (error) {
      // Keep the response identical for known and unknown email addresses.
      console.warn("[auth/password/reset] request was not accepted:", error.message);
    }

    return NextResponse.json({
      ok: true,
      message: "Если аккаунт существует, письмо со ссылкой для сброса пароля отправлено.",
    });
  } catch (error) {
    console.error("[auth/password/reset] failed:", error);
    return NextResponse.json({ error: "Не удалось отправить ссылку. Попробуйте позже." }, { status: 503 });
  }
}
