// GET /api/auth/oauth/[provider]
// OAuth initiation endpoint with server-side state and PKCE.
//
// Supported providers: google, yandex, vk, telegram.
// If credentials are absent or contain template placeholders, returns 501.
// With real credentials, constructs and returns the provider authorization URL.

import { NextRequest, NextResponse } from "next/server";
import { isPlaceholderValue } from "@/lib/placeholder-value";
import { createHash, randomBytes } from "crypto";
import { validateCsrfToken, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from "@/lib/csrf";

type Provider = "google" | "yandex" | "vk" | "telegram";

const SUPPORTED_PROVIDERS: Provider[] = ["google", "yandex", "vk", "telegram"];

/** Returns true for missing or template-placeholder provider credentials. */
function isStubValue(value: string | undefined): boolean {
  return isPlaceholderValue(value);
}

/**
 * Reads OAuth credentials for a provider from env vars.
 * Returns `null` if any required value is missing or stubbed.
 */
function getProviderConfig(provider: Provider): {
  clientId: string;
  redirectUri: string;
} | null {
  switch (provider) {
    case "google": {
      const clientId = process.env.GOOGLE_CLIENT_ID;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
      const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT;
      // Callback uses Google's confidential-client token exchange.
      if (isStubValue(clientId) || isStubValue(clientSecret) || isStubValue(redirectUri)) return null;
      return { clientId: clientId!, redirectUri: redirectUri! };
    }
    case "yandex": {
      const clientId = process.env.YANDEX_CLIENT_ID;
      const redirectUri = process.env.YANDEX_OAUTH_REDIRECT;
      if (isStubValue(clientId) || isStubValue(redirectUri)) return null;
      return { clientId: clientId!, redirectUri: redirectUri! };
    }
    case "vk": {
      const clientId = process.env.VK_CLIENT_ID;
      const redirectUri = process.env.VK_OAUTH_REDIRECT;
      if (isStubValue(clientId) || isStubValue(redirectUri)) return null;
      return { clientId: clientId!, redirectUri: redirectUri! };
    }
    case "telegram":
      // Telegram Login uses a separate signed-widget flow, not this OAuth code flow.
      return null;
    default:
      return null;
  }
}

/**
 * Builds the authorization URL for the given provider.
 * Production implementation — would actually redirect the browser.
 */
function buildAuthorizationUrl(
  provider: Provider,
  config: { clientId: string; redirectUri: string },
  state: string,
  codeChallenge: string,
  nonce: string
): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    state,
  });

  switch (provider) {
    case "google": {
      params.set("scope", "openid email profile");
      params.set("nonce", nonce);
      params.set("code_challenge", codeChallenge);
      params.set("code_challenge_method", "S256");
      params.set("prompt", "select_account");
      return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    }
    case "yandex": {
      params.set("scope", "login:email login:info");
      params.set("code_challenge", codeChallenge);
      params.set("code_challenge_method", "S256");
      return `https://oauth.yandex.ru/authorize?${params.toString()}`;
    }
    case "vk": {
      // Современный VK ID (OAuth 2.1), не legacy oauth.vk.com.
      params.set("scope", "vkid.personal_info email");
      params.set("code_challenge", codeChallenge);
      params.set("code_challenge_method", "s256");
      return `https://id.vk.ru/authorize?${params.toString()}`;
    }
    case "telegram": {
      // Telegram Login Widget uses a JS-based flow; here we return the bot
      // login page URL as a fallback for direct-browser flows.
      const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
      const botUsername = botToken.split(":")[0] ? "your_bot" : "your_bot";
      return `https://oauth.telegram.org/auth?bot_id=${botUsername}&origin=${encodeURIComponent(
        config.redirectUri
      )}&request_access=write&return_to=${encodeURIComponent(config.redirectUri)}`;
    }
    default:
      return "";
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider: rawProvider } = await params;
  const provider = rawProvider.toLowerCase() as Provider;
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    return NextResponse.json({ error: "Unsupported OAuth provider", provider: rawProvider }, { status: 400 });
  }
  if (request.nextUrl.searchParams.get("mode") !== "check") {
    return NextResponse.json({ error: "OAuth initiation requires a CSRF-protected POST request" }, { status: 405 });
  }
  const config = getProviderConfig(provider);
  return NextResponse.json({ provider, configured: Boolean(config) }, {
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider: rawProvider } = await params;
  const provider = rawProvider.toLowerCase() as Provider;
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    return NextResponse.json({ error: "Unsupported OAuth provider", provider: rawProvider }, { status: 400 });
  }

  const origin = request.headers.get("origin");
  let trustedOrigin = request.nextUrl.origin;
  try {
    if (process.env.NEXT_PUBLIC_APP_URL) trustedOrigin = new URL(process.env.NEXT_PUBLIC_APP_URL).origin;
  } catch {
    return NextResponse.json({ error: "OAuth application origin is misconfigured" }, { status: 503 });
  }
  if (!origin || origin !== trustedOrigin) {
    return NextResponse.json({ error: "Cross-origin OAuth initiation is forbidden" }, { status: 403 });
  }
  const csrfCookie = request.cookies.get(CSRF_COOKIE_NAME)?.value ?? null;
  if (!validateCsrfToken(csrfCookie, request.headers.get(CSRF_HEADER_NAME))) {
    return NextResponse.json({ error: "CSRF validation failed" }, { status: 403 });
  }

  const body = await request.json().catch(() => null) as {
    returnTo?: unknown;
    consentPd?: unknown;
    consentTerms?: unknown;
    consentOffer?: unknown;
  } | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid OAuth request body" }, { status: 400 });
  }

  const config = getProviderConfig(provider);
  if (!config) {
    return NextResponse.json({ error: "OAuth provider not configured", provider, stub: true }, { status: 501 });
  }

  const requestedReturnTo = typeof body.returnTo === "string" ? body.returnTo : "/dashboard";
  let returnTo = "/dashboard";
  if (
    requestedReturnTo.startsWith("/") &&
    !requestedReturnTo.startsWith("//") &&
    !requestedReturnTo.includes("\\") &&
    !/[\\u0000-\\u001f\\u007f]/.test(requestedReturnTo)
  ) {
    try {
      const candidate = new URL(requestedReturnTo, trustedOrigin);
      if (candidate.origin === trustedOrigin) {
        returnTo = `${candidate.pathname}${candidate.search}${candidate.hash}`;
      }
    } catch {
      returnTo = "/dashboard";
    }
  }

  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const redirectUrl = buildAuthorizationUrl(provider, config, state, codeChallenge, nonce);
  const secureCookies = request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
  const response = NextResponse.json({ authorizationUrl: redirectUrl }, {
    headers: { "Cache-Control": "no-store, no-cache, must-revalidate, private" },
  });

  response.cookies.set(`oauth_state_${provider}`, state, {
    httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 600, path: "/api/auth/oauth",
  });
  response.cookies.set(`oauth_return_to_${provider}`, returnTo, {
    httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 600, path: "/api/auth/oauth",
  });
  response.cookies.set("oauth_consent_pd_" + provider, body.consentPd === true ? "1" : "0", {
    httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 600, path: "/api/auth/oauth",
  });
  response.cookies.set("oauth_consent_terms_" + provider, body.consentTerms === true ? "1" : "0", {
    httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 600, path: "/api/auth/oauth",
  });
  response.cookies.set("oauth_consent_offer_" + provider, body.consentOffer === true ? "1" : "0", {
    httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 600, path: "/api/auth/oauth",
  });
  if (provider === "google" || provider === "vk" || provider === "yandex") {
    response.cookies.set(`oauth_verifier_${provider}`, codeVerifier, {
      httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 600, path: "/api/auth/oauth",
    });
  }
  if (provider === "google") {
    response.cookies.set("oauth_nonce_google", nonce, {
      httpOnly: true, sameSite: "lax", secure: secureCookies, maxAge: 600, path: "/api/auth/oauth",
    });
  }
  return response;
}
