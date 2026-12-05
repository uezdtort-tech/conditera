import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/auth/oauth/[provider]/route";

const ORIGIN = "https://conditera.test";
const CSRF = "unit-test-csrf-token";

function checkRequest(provider: string) {
  return new NextRequest(`${ORIGIN}/api/auth/oauth/${provider}?mode=check`);
}

function startRequest(provider: string, body: Record<string, unknown>) {
  return new NextRequest(`${ORIGIN}/api/auth/oauth/${provider}`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      cookie: `csrf_token=${CSRF}`,
      "x-csrf-token": CSRF,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function context(provider: string) {
  return { params: Promise.resolve({ provider }) };
}

describe("OAuth initiation — Yandex ID and VK ID", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", ORIGIN);
    vi.stubEnv("YANDEX_CLIENT_ID", "yandex-client-id");
    vi.stubEnv("YANDEX_OAUTH_REDIRECT", "https://app.conditera.test/api/auth/oauth/yandex/callback");
    vi.stubEnv("VK_CLIENT_ID", "vk-client-id");
    vi.stubEnv("VK_OAUTH_REDIRECT", "https://app.conditera.test/api/auth/oauth/vk/callback");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("создаёт Yandex authorization URL с PKCE S256, state и отдельными согласиями", async () => {
    const response = await POST(startRequest("yandex", {
      returnTo: "/dashboard?tab=orders",
      consentPd: true,
      consentTerms: true,
    }), context("yandex"));
    const data = await response.json() as { authorizationUrl: string };
    const location = new URL(data.authorizationUrl);

    expect(response.status).toBe(200);
    expect(location.origin + location.pathname).toBe("https://oauth.yandex.ru/authorize");
    expect(location.searchParams.get("client_id")).toBe("yandex-client-id");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("scope")).toContain("login:email");
    expect(response.cookies.get("oauth_state_yandex")?.value).toBe(location.searchParams.get("state"));
    expect(response.cookies.get("oauth_verifier_yandex")?.value).toBeTruthy();
    expect(response.cookies.get("oauth_return_to_yandex")?.value).toBe("/dashboard?tab=orders");
    expect(response.cookies.get("oauth_consent_pd_yandex")?.value).toBe("1");
    expect(response.cookies.get("oauth_consent_terms_yandex")?.value).toBe("1");
  });

  it("создаёт VK ID authorization URL с PKCE и state", async () => {
    const response = await POST(startRequest("vk", { returnTo: "/dashboard" }), context("vk"));
    const data = await response.json() as { authorizationUrl: string };
    const location = new URL(data.authorizationUrl);

    expect(response.status).toBe(200);
    expect(location.origin + location.pathname).toBe("https://id.vk.ru/authorize");
    expect(location.searchParams.get("client_id")).toBe("vk-client-id");
    expect(location.searchParams.get("code_challenge_method")).toBe("s256");
    expect(location.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("scope")).toBe("vkid.personal_info email");
    expect(response.cookies.get("oauth_state_vk")?.value).toBe(location.searchParams.get("state"));
    expect(response.cookies.get("oauth_verifier_vk")?.value).toBeTruthy();
    expect(response.cookies.get("oauth_return_to_vk")?.value).toBe("/dashboard");
  });

  it("не принимает внешний returnTo и возвращает пользователя только на внутренний dashboard", async () => {
    const response = await POST(startRequest("yandex", {
      returnTo: "https://evil.example/steal",
    }), context("yandex"));
    const data = await response.json() as { authorizationUrl: string };

    expect(response.status).toBe(200);
    expect(new URL(data.authorizationUrl).origin).toBe("https://oauth.yandex.ru");
    expect(response.cookies.get("oauth_return_to_yandex")?.value).toBe("/dashboard");
  });

  it("запрещает запуск OAuth через GET даже при передаче returnTo", async () => {
    const response = await GET(new NextRequest(`${ORIGIN}/api/auth/oauth/yandex?returnTo=%2Fdashboard`), context("yandex"));
    expect(response.status).toBe(405);
    expect(await response.json()).toMatchObject({ error: "OAuth initiation requires a CSRF-protected POST request" });
  });

  it("режим check сообщает, настроен ли провайдер, без запуска OAuth", async () => {
    const configured = await GET(checkRequest("vk"), context("vk"));
    expect(configured.status).toBe(200);
    expect(await configured.json()).toEqual({ provider: "vk", configured: true });

    vi.stubEnv("VK_CLIENT_ID", "stub_vk_client");
    const notConfigured = await GET(checkRequest("vk"), context("vk"));
    expect(await notConfigured.json()).toEqual({ provider: "vk", configured: false });
  });

  it("возвращает безопасные ошибки для неподдерживаемого и ненастроенного провайдера", async () => {
    const unsupported = await POST(startRequest("unknown", {}), context("unknown"));
    expect(unsupported.status).toBe(400);

    vi.stubEnv("YANDEX_CLIENT_ID", "stub_yandex_client");
    const unconfigured = await POST(startRequest("yandex", {}), context("yandex"));
    expect(unconfigured.status).toBe(501);
  });

  it("отклоняет OAuth POST с Origin другого сайта даже при валидном CSRF-токене", async () => {
    const request = new NextRequest(`${ORIGIN}/api/auth/oauth/yandex`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        cookie: `csrf_token=${CSRF}`,
        "x-csrf-token": CSRF,
        "content-type": "application/json",
      },
      body: JSON.stringify({ returnTo: "/dashboard" }),
    });
    const response = await POST(request, context("yandex"));
    expect(response.status).toBe(403);
  });

  it("отклоняет OAuth POST без корректной double-submit CSRF-пары", async () => {
    const request = new NextRequest(`${ORIGIN}/api/auth/oauth/yandex`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ returnTo: "/dashboard" }),
    });
    const response = await POST(request, context("yandex"));
    expect(response.status).toBe(403);
  });
});