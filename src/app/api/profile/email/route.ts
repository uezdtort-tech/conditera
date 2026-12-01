/**
 * POST /api/profile/email — запрос подтверждённой смены email через Supabase Auth.
 * До подтверждения нового адреса профиль не переключается на него.
 */
import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { getUserFromRequest } from "@/lib/auth";
import { createSupabaseAuthProbeClient } from "@/lib/supabase/server";
import { resolveSupabaseServerUrl, SUPABASE_COOKIE_NAME } from "@/lib/supabase/url";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Не авторизован" }, { status: 401 });

  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!anonKey || !user.email) {
    return NextResponse.json({ error: "Сервис смены email временно недоступен" }, { status: 503 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const { newEmail, password } = body as { newEmail?: unknown; password?: unknown };
    if (typeof newEmail !== "string" || typeof password !== "string" || !newEmail.trim() || !password) {
      return NextResponse.json({ error: "Укажите новый email и текущий пароль" }, { status: 400 });
    }

    const normalizedEmail = newEmail.trim().toLowerCase();
    if (normalizedEmail.length > 254 || !EMAIL_RE.test(normalizedEmail)) {
      return NextResponse.json({ error: "Некорректный email" }, { status: 400 });
    }
    if (normalizedEmail === user.email.toLowerCase()) {
      return NextResponse.json({ error: "Новый email совпадает с текущим" }, { status: 400 });
    }

    const { data: existing } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("email", normalizedEmail)
      .neq("id", user.id)
      .maybeSingle();
    if (existing) {
      return NextResponse.json({ error: "Этот email уже используется другим аккаунтом" }, { status: 409 });
    }

    const probe = createSupabaseAuthProbeClient();
    const { error: verifyError } = await probe.auth.signInWithPassword({
      email: user.email,
      password,
    });
    if (verifyError) {
      return NextResponse.json({ error: "Текущий пароль неверен" }, { status: 403 });
    }
    const { data: verifiedUser, error: verifiedUserError } = await probe.auth.getUser();
    const { data: verifiedSession, error: verifiedSessionError } = await probe.auth.getSession();
    if (verifiedUserError || verifiedSessionError || verifiedUser.user?.id !== user.id || !verifiedSession.session) {
      return NextResponse.json({ error: "Текущий пароль неверен" }, { status: 403 });
    }
    const { error: probeSignOutError } = await probe.auth.signOut({ scope: "local" });
    if (probeSignOutError) {
      console.error("[profile/email] temporary GoTrue probe cleanup failed:", probeSignOutError.message);
      return NextResponse.json({ error: "Не удалось безопасно завершить проверочную сессию" }, { status: 503 });
    }

    // Запрос отправляется от имени текущей GoTrue-сессии: Supabase применяет
    // собственный процесс подтверждения адреса, а не меняет auth.users напрямую.
    const response = NextResponse.json({
      success: true,
      confirmationRequired: true,
      message: "Проверьте почту и подтвердите новый адрес. До подтверждения текущий email остаётся активным.",
    });
    const supabase = createServerClient(resolveSupabaseServerUrl(), anonKey, {
      cookieOptions: {
        name: SUPABASE_COOKIE_NAME,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
      },
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (cookiesToSet) => {
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    });

    const emailRedirectTo = new URL("/auth/callback?flow=magic&returnTo=/dashboard", request.url).toString();
    const { error } = await supabase.auth.updateUser(
      { email: normalizedEmail },
      { emailRedirectTo },
    );
    if (error) {
      console.warn("[profile/email] GoTrue update rejected:", error.message);
      return NextResponse.json({ error: "Не удалось запросить смену email. Проверьте адрес и повторите попытку." }, { status: 400 });
    }
    return response;
  } catch (error) {
    console.error("[profile/email] update failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Внутренняя ошибка при смене email" }, { status: 503 });
  }
}
