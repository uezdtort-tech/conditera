import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";

const CHALLENGE_COOKIE = "conditera_tfa_challenge";
const CHALLENGE_COOKIE_PATH = "/api/auth/2fa/oauth-challenge";

/**
 * Одноразово передаёт OAuth 2FA challenge из HttpOnly-cookie клиентской форме.
 * Сами access/refresh tokens в cookie не лежат: они зашифрованы внутри
 * короткоживущего tfaTempToken и восстанавливаются только после проверки TOTP.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const challenge = request.cookies.get(CHALLENGE_COOKIE)?.value;
  const response = challenge
    ? NextResponse.json({ tfaRequired: true, tfaTempToken: challenge })
    : NextResponse.json({ error: "OAuth challenge отсутствует или уже использован" }, { status: 404 });

  response.cookies.set(CHALLENGE_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 0,
    path: CHALLENGE_COOKIE_PATH,
  });
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  response.headers.set("Pragma", "no-cache");
  return response;
}
