import { redirect } from "next/navigation";
import { getSupabaseServer } from "@/lib/supabase/server";
import { isUserSessionActive } from "@/lib/session-registry";

/**
 * /login — страница входа (server component).
 *
 * Если пользователь уже залогинен → редирект на /dashboard.
 * Проверка идёт по единому auth-контракту: cookie cd_session (app-JWT),
 * затем легаси Supabase GoTrue-сессия.
 * Иначе → показывает единую клиентскую AuthModal (как на главной).
 */

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ returnTo?: string; oauthError?: string }>;
}) {
  const params = await searchParams;
  const requestedReturnTo = params.returnTo || "/dashboard";
  const returnTo = requestedReturnTo.startsWith("/") &&
    !requestedReturnTo.startsWith("//") &&
    !requestedReturnTo.includes("\\") &&
    !/[\r\n]/.test(requestedReturnTo)
    ? requestedReturnTo
    : "/dashboard";

  // Только активная нативная GoTrue-сессия с действующей записью устройства.
  const supabase = await getSupabaseServer();
  const [{ data: { user } }, { data: { session } }] = await Promise.all([
    supabase.auth.getUser(),
    supabase.auth.getSession(),
  ]);
  if (user && session) {
    const claimsPart = session.access_token.split(".")[1];
    const claims = JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8")) as { session_id?: string; sub?: string };
    if (claims.session_id && claims.sub === user.id &&
        await isUserSessionActive(claims.session_id, user.id)) {
      redirect(returnTo);
    }
  }

  return <LoginClient returnTo={returnTo} oauthError={params.oauthError} />;
}

// Lazy load client component
import LoginClient from "./login-client";
