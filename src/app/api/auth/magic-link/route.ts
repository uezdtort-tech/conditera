import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { resolveSupabaseServerUrl } from "@/lib/supabase/url";
import { checkFraudLimit } from "@/lib/anti-fraud";

export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await request.json().catch(() => ({})) as { email?: unknown; returnTo?: unknown };
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "Укажите корректный email" }, { status: 400 });
    }

    const limit = await checkFraudLimit(request, "login");
    if (!limit.allowed) {
      return NextResponse.json({ error: "Слишком много попыток. Попробуйте позже." }, { status: 429 });
    }

    const origin = new URL(request.url).origin;
    const requestedReturnTo = typeof body.returnTo === "string" ? body.returnTo : "";
    let returnTo = "/dashboard";
    if (
      requestedReturnTo.startsWith("/") &&
      !requestedReturnTo.startsWith("//") &&
      !requestedReturnTo.includes("\\") &&
      !/[\\u0000-\\u001f\\u007f]/.test(requestedReturnTo)
    ) {
      try {
        const candidate = new URL(requestedReturnTo, origin);
        if (candidate.origin === origin) {
          returnTo = `${candidate.pathname}${candidate.search}${candidate.hash}`;
        }
      } catch {
        // Keep the safe same-origin dashboard fallback.
      }
    }
    const redirectTo = new URL("/auth/callback", origin);
    redirectTo.searchParams.set("flow", "magic");
    redirectTo.searchParams.set("returnTo", returnTo);

    const response = NextResponse.json({
      ok: true,
      message: "Если аккаунт существует, письмо со ссылкой для входа отправлено.",
    });
    const supabaseUrl = resolveSupabaseServerUrl();
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) throw new Error("Supabase URL/anon key is not configured");

    // Persist the PKCE verifier in the response cookie so the callback can
    // exchange the one-time code on the same browser without exposing tokens.
    const auth = createServerClient(supabaseUrl, anonKey, {
      auth: { flowType: "pkce", autoRefreshToken: false, persistSession: true, detectSessionInUrl: false },
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (cookies) => {
          cookies.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    });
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
    return response;
  } catch (error) {
    console.error("[auth/magic-link] failed:", error);
    return NextResponse.json({ error: "Не удалось отправить ссылку. Попробуйте позже." }, { status: 503 });
  }
}
