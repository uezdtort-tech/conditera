/**
 * middleware.ts — обновление Supabase сессии при каждом запросе.
 *
 * Next.js middleware запускается до всех route handlers.
 * Здесь мы refresh access token если он истёк, и сохраняем в cookies.
 *
 * Документация: https://supabase.com/docs/guides/auth/server-side/nextjs
 */

import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { resolveSupabaseServerUrl, SUPABASE_COOKIE_NAME } from "./url";

const supabaseUrl = resolveSupabaseServerUrl();
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

export async function updateSession(request: NextRequest): Promise<NextResponse> {
  let response = NextResponse.next({ request });

  // Если Supabase не настроен — пропускаем (dev mode без auth)
  if (!supabaseAnonKey) {
    return response;
  }

  try {
    const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookieOptions: { name: SUPABASE_COOKIE_NAME, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          );
        },
      },
    });

    // Проверяем GoTrue identity; getUser автоматически обновляет истёкший access token.
    const {
      data: { user },
    } = await supabase.auth.getUser();

    const hasBearer =
      request.headers.get("authorization")?.toLowerCase().startsWith("bearer ") ?? false;
    const isProtectedPage = request.nextUrl.pathname === "/dashboard" ||
      request.nextUrl.pathname.startsWith("/dashboard/");

    // GoTrue identity недостаточно: персональная сессия должна оставаться
    // активной в реестре устройств Conditera.
    let hasActiveRegistrySession = false;
    if (user && isProtectedPage) {
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.access_token) {
        try {
          const claimsPart = session.access_token.split(".")[1];
          let encoded = claimsPart.replace(/-/g, "+").replace(/_/g, "/");
          encoded += "=".repeat((4 - encoded.length % 4) % 4);
          const claims = JSON.parse(atob(encoded)) as { sub?: string; session_id?: string };
          const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
          if (claims.sub === user.id && claims.session_id && serviceKey) {
            const query = new URLSearchParams({
              select: "id",
              id: `eq.${claims.session_id}`,
              user_id: `eq.${user.id}`,
              revoked_at: "is.null",
              expires_at: `gt.${new Date().toISOString()}`,
              limit: "1",
            });
            const check = await fetch(`${supabaseUrl}/rest/v1/user_sessions?${query}`, {
              headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
              cache: "no-store",
            });
            if (check.ok) {
              const rows = await check.json() as Array<{ id: string }>;
              hasActiveRegistrySession = Array.isArray(rows) && rows.length === 1;
            }
          }
        } catch {
          hasActiveRegistrySession = false;
        }
      }
    }

    // API-маршруты не превращаем в HTML redirect: они вернут JSON 401.
    if ((!user || (isProtectedPage && !hasActiveRegistrySession)) && !hasBearer && isProtectedPage) {
      return NextResponse.redirect(new URL("/login", request.url));
    }
  } catch (e) {
    console.error("[middleware] Supabase session update failed:", (e as Error).message);
  }

  return response;
}
