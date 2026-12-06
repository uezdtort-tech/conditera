import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";

const baseUrl = process.env.E2E_BASE_URL || "http://127.0.0.1:3000";
const origin = new URL(baseUrl).origin;

const providers = [
  {
    id: "yandex",
    authorizeOrigin: "https://oauth.yandex.ru",
    callback: process.env.YANDEX_OAUTH_REDIRECT || new URL("/api/auth/oauth/yandex/callback", baseUrl).toString(),
    challengeMethod: "S256",
  },
  {
    id: "vk",
    authorizeOrigin: "https://id.vk.ru",
    callback: process.env.VK_OAUTH_REDIRECT || new URL("/api/auth/oauth/vk/callback", baseUrl).toString(),
    challengeMethod: "s256",
  },
  {
    id: "google",
    authorizeOrigin: "https://accounts.google.com",
    callback: process.env.GOOGLE_OAUTH_REDIRECT || new URL("/api/auth/oauth/google/callback", baseUrl).toString(),
    challengeMethod: "S256",
  },
] as const;

/**
 * Запускает OAuth тем же безопасным контрактом, что и AuthModal:
 * отдельная выдача double-submit CSRF-cookie и POST с токеном в заголовке.
 * API возвращает authorizationUrl JSON-ответом; браузер переходит по нему
 * только после получения ответа, а не через небезопасный GET redirect.
 */
async function startOAuth(
  request: APIRequestContext,
  provider: string,
  body: Record<string, unknown> = {},
): Promise<APIResponse> {
  const csrfResponse = await request.get(baseUrl + "/api/csrf-token");
  expect(csrfResponse.status()).toBe(200);
  const { token } = await csrfResponse.json() as { token: string };
  expect(token).toBeTruthy();
  // APIRequestContext cookie persistence is not guaranteed across all runner
  // configurations. Forward the exact double-submit cookie issued by this
  // response, rather than relying on an implicit browser cookie jar.
  const csrfSetCookie = (await csrfResponse.headersArray())
    .find((header) => header.name.toLowerCase() === "set-cookie" && header.value.startsWith("csrf_token="))
    ?.value;
  expect(csrfSetCookie, "CSRF endpoint must issue its matching cookie").toBeTruthy();
  const csrfCookie = csrfSetCookie!.split(";", 1)[0];

  return request.post(baseUrl + "/api/auth/oauth/" + provider, {
    headers: {
      origin,
      cookie: csrfCookie,
      "x-csrf-token": token,
    },
    data: body,
    maxRedirects: 0,
  });
}

test.describe("OAuth providers", () => {
  for (const provider of providers) {
    test(provider.id + " reports configured and starts Authorization Code + PKCE", async ({ request }) => {
      const check = await request.get(baseUrl + "/api/auth/oauth/" + provider.id + "?mode=check");
      expect(check.status()).toBe(200);
      expect((await check.json()).configured).toBe(true);

      const response = await startOAuth(request, provider.id, {
        returnTo: "/dashboard/orders",
        consentPd: true,
        consentTerms: true,
      });
      expect(response.status()).toBe(200);

      const data = await response.json() as { authorizationUrl: string };
      expect(data.authorizationUrl).toBeTruthy();
      const authorizeUrl = new URL(data.authorizationUrl);
      expect(authorizeUrl.origin).toBe(provider.authorizeOrigin);
      expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(provider.callback);
      expect(authorizeUrl.searchParams.get("response_type")).toBe("code");
      expect(authorizeUrl.searchParams.get("state")).toBeTruthy();
      expect(authorizeUrl.searchParams.get("code_challenge")).toBeTruthy();
      expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe(provider.challengeMethod);

      const setCookies = (await response.headersArray())
        .filter((header) => header.name.toLowerCase() === "set-cookie")
        .map((header) => header.value)
        .join("\n");
      expect(setCookies).toContain("oauth_state_" + provider.id);
      expect(setCookies).toContain("oauth_return_to_" + provider.id);
      expect(setCookies).toContain("oauth_verifier_" + provider.id);
      expect(setCookies).toContain("oauth_consent_pd_" + provider.id);
      expect(setCookies).toContain("oauth_consent_terms_" + provider.id);
    });
  }

  test("rejects an external returnTo and falls back to the dashboard", async ({ request }) => {
    const response = await startOAuth(request, "yandex", {
      returnTo: "https://evil.example",
      consentPd: true,
      consentTerms: true,
    });
    expect(response.status()).toBe(200);
    const cookies = (await response.headersArray())
      .filter((header) => header.name.toLowerCase() === "set-cookie")
      .map((header) => header.value);
    const returnToCookie = cookies.find((value) => value.includes("oauth_return_to_yandex"));
    expect(returnToCookie).toContain("%2Fdashboard");
  });

  test("returns provider cancellation to the login page", async ({ request }) => {
    const start = await startOAuth(request, "yandex", {
      returnTo: "/dashboard",
      consentPd: true,
      consentTerms: true,
    });
    expect(start.status()).toBe(200);

    const response = await request.get(
      baseUrl + "/api/auth/oauth/yandex/callback?error=access_denied",
      { maxRedirects: 0 }
    );
    expect(response.status()).toBe(302);
    const location = new URL(response.headers()["location"]);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("oauthError")).toBeTruthy();
  });

  test("preserves a safe returnTo when the user cancels provider authorization", async ({ request }) => {
    const start = await startOAuth(request, "yandex", {
      returnTo: "/dashboard/orders?status=active",
      consentPd: true,
      consentTerms: true,
    });
    expect(start.status()).toBe(200);

    const callback = await request.get(
      baseUrl + "/api/auth/oauth/yandex/callback?error=access_denied",
      { maxRedirects: 0 }
    );
    expect(callback.status()).toBe(302);
    const location = new URL(callback.headers()["location"]);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("returnTo")).toBe("/dashboard/orders?status=active");
  });

  test("rejects callback without matching state before contacting provider", async ({ request }) => {
    const response = await request.get(
      baseUrl + "/api/auth/oauth/yandex/callback?code=fake-code&state=wrong-state",
      { maxRedirects: 0 }
    );
    expect(response.status()).toBe(302);
    const location = new URL(response.headers()["location"]);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("oauthError")).toContain("state");
  });
});