import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const USER_ID = "11111111-1111-4111-8111-111111111106";
const SESSION_ID = "22222222-2222-4222-8222-222222222206";
const REFRESH_TOKEN = "native-gotrue-refresh-token";
const ACCESS_TOKEN = [
  "eyJhbGciOiJIUzI1NiJ9",
  Buffer.from(JSON.stringify({ sub: USER_ID, session_id: SESSION_ID })).toString("base64url"),
  "test-signature",
].join(".");

type Row = Record<string, unknown>;
let profile: Row | null = {
  id: USER_ID,
  email: "customer@demo.ru",
  name: "Ольга Демо",
  is_blocked: false,
  deleted_at: null,
  account_type: "B2C",
};

vi.mock("@/lib/rate-limit", () => ({
  enforceRateLimit: vi.fn(async () => null),
  getClientIP: () => "127.0.0.1",
}));

vi.mock("@/lib/http-helpers", () => ({
  safeJsonBody: vi.fn(async (req: Request) => {
    const text = await req.text();
    try { return { data: JSON.parse(text) }; }
    catch { return { data: null }; }
  }),
}));

vi.mock("@/lib/session-registry", () => ({
  isUserSessionActive: vi.fn(async () => true),
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: (_url: string, _key: string, options: { cookies: { setAll: (cookies: Array<{ name: string; value: string; options?: Record<string, unknown> }>) => void } }) => ({
    auth: {
      setSession: async (tokens: { access_token: string; refresh_token: string }) => {
        options.cookies.setAll([{
          name: "sb-conditera-auth-token",
          value: JSON.stringify(tokens),
          options: { path: "/", httpOnly: true },
        }]);
        return { data: { session: tokens }, error: null };
      },
    },
  }),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    auth: {
      refreshSession: vi.fn(async () => ({
        data: {
          user: { id: USER_ID },
          session: {
            access_token: ACCESS_TOKEN,
            refresh_token: "rotated-native-refresh-token",
            expires_at: 1_900_000_000,
          },
        },
        error: null,
      })),
    },
  })),
}));

vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const api: Record<string, unknown> = {};
      const chain = () => api;
      Object.assign(api, {
        select: chain,
        eq: chain,
        maybeSingle: () => Promise.resolve({ data: table === "profiles" ? profile : null, error: null }),
      });
      return api;
    },
  },
}));

import { POST } from "./route";

function refreshReq(): Promise<Response> {
  const req = new NextRequest("http://localhost/api/auth/refresh", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refreshToken: REFRESH_TOKEN }),
  });
  return POST(req) as unknown as Promise<Response>;
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://supabase.test";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  profile = {
    id: USER_ID,
    email: "customer@demo.ru",
    name: "Ольга Демо",
    is_blocked: false,
    deleted_at: null,
    account_type: "B2C",
  };
});

describe("POST /api/auth/refresh — GoTrue refresh + device registry", () => {
  it("заблокированный профиль → 403 ACCOUNT_BLOCKED и cookie очищены", async () => {
    profile = { ...profile!, is_blocked: true };
    const res = await refreshReq();
    expect(res.status).toBe(403);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("ACCOUNT_BLOCKED");

    const setCookies = res.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith("sb-conditera-auth-token=;") && c.includes("Max-Age=0"))).toBe(true);
  });

  it("активный профиль → возвращает токены, выпущенные GoTrue", async () => {
    const res = await refreshReq();
    expect(res.status).toBe(200);
    const body = await res.json() as { accessToken: string; refreshToken?: string; expiresAt: number };
    expect(body.accessToken).toBe(ACCESS_TOKEN);
    expect(body.refreshToken).toBeUndefined();
    expect(body.expiresAt).toBe(1_900_000_000);
    const setCookies = res.headers.getSetCookie();
    expect(setCookies.some((cookie) => cookie.startsWith("sb-conditera-auth-token="))).toBe(true);
    expect(setCookies.some((cookie) => cookie.includes("rotated-native-refresh-token"))).toBe(true);
  });
});
