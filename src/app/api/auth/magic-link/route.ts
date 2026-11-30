import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAuthProbeClient } from "@/lib/supabase/server";
import { checkFraudLimit, getClientIP } from "@/lib/anti-fraud";

export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await request.json().catch(() => ({})) as { email?: unknown; returnTo?: unknown };
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "Укажите корректный email" }, { status: 400 });
    }

    const limit = await checkFraudLimit("login", getClientIP(request));
    if (!limit.allowed) {
      return NextResponse.json({ error: "Слишком много попыток. Попробуйте позже." }, { status: 429 });
    }

    const origin = new URL(request.url).origin;
    const returnTo = typeof body.returnTo === "string" && body.returnTo.startsWith("/") && !body.returnTo.startsWith("//")
      ? body.returnTo
      : "/dashboard";
    const redirectTo = new URL("/auth/callback", origin);
    redirectTo.searchParams.set("flow", "magic");
    redirectTo.searchParams.set("returnTo", returnTo);

    const auth = createSupabaseAuthProbeClient();
    const { error } = await auth.auth.signInWithOtp({
      email,
      options: {
        emailRedirectTo: redirectTo.toString(),
        shouldCreateUser: false,
      },
    });
    if (error) {
      // Do not disclose whether the address is registered.
      console.warn("[auth/magic-link] request was not accepted:", error.message);
    }

    return NextResponse.json({
      ok: true,
      message: "Если аккаунт существует, письмо со ссылкой для входа отправлено.",
    });
  } catch (error) {
    console.error("[auth/magic-link] failed:", error);
    return NextResponse.json({ error: "Не удалось отправить ссылку. Попробуйте позже." }, { status: 503 });
  }
}
