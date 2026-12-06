import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const USER_ID = "11111111-1111-4111-8111-111111111106";
const SESSION_ID = "22222222-2222-4222-8222-222222222206";
const ACCESS_TOKEN = [
  "eyJhbGciOiJIUzI1NiJ9",
  Buffer.from(JSON.stringify({ sub: USER_ID, session_id: SESSION_ID, exp: 1_900_000_000 })).toString("base64url"),
  "test-signature",
].join(".");

type Row = Record<string, unknown>;
let profile: Row | null = {
  id: USER_ID,
  name: "Ольга Демо",
  email: "customer@demo.ru",
  account_type: "individual",
  is_blocked: false,
  deleted_at: null,
  avatar_url: null,
};
let roles = ["CUSTOMER"];

vi.mock("@/lib/session-registry", () => ({
  isUserSessionActive: vi.fn(async () => true),
}));

vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: () => {
      const query: Record<string, unknown> = {};
      query.select = () => query;
      query.eq = () => query;
      query.is = () => query;
      query.maybeSingle = async () => ({ data: { auth_method: "password" }, error: null });
      return query;
    },
  },
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: (_url: string, _key: string, options: { cookies: { getAll: () => Array<{ name: string; value: string }> } }) => {
    const hasCookie = options.cookies.getAll().some(({ name }) => name === "sb-conditera-auth-token");
    return {
      auth: {
        getUser: async () => ({ data: { user: hasCookie ? { id: USER_ID, email: "customer@demo.ru", user_metadata: {} } : null }, error: null }),
        getSession: async () => ({ data: { session: hasCookie ? { access_token: ACCESS_TOKEN, expires_at: 1_900_000_000 } : null }, error: null }),
      },
      from: (table: string) => {
        const query: Record<string, unknown> = {};
        query.select = () => query;
        query.eq = () => query;
        query.single = async () => ({ data: table === "profiles" ? profile : null, error: null });
        query.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve({ data: table === "user_roles" ? roles.map((role) => ({ role, is_active: true })) : [], error: null }).then(resolve, reject);
        return query;
      },
    };
  },
}));

import { GET } from "./route";

function sessionReq(withCookie: boolean): Promise<Response> {
  const req = new NextRequest("http://localhost/api/auth/session", {
    method: "GET",
    headers: withCookie
      ? { cookie: `sb-conditera-auth-token=${encodeURIComponent(JSON.stringify({ access_token: ACCESS_TOKEN, refresh_token: "refresh" }))}` }
      : {},
  });
  return GET(req) as unknown as Promise<Response>;
}

beforeEach(() => {
  process.env.SUPABASE_INTERNAL_URL = "http://supabase.test";
  process.env.SUPABASE_INTERNAL_URL = "http://supabase.test";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://supabase.test";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  profile = {
    id: USER_ID,
    name: "Ольга Демо",
    email: "customer@demo.ru",
    account_type: "individual",
    is_blocked: false,
    deleted_at: null,
    avatar_url: null,
  };
  roles = ["CUSTOMER"];
});

describe("GET /api/auth/session — native GoTrue SSR session", () => {
  it("заблокированный профиль → 403 ACCOUNT_BLOCKED и GoTrue cookie очищена", async () => {
    profile = { ...profile!, is_blocked: true };
    const res = await sessionReq(true);
    expect(res.status).toBe(403);
    const body = await res.json() as { error: string; message: string; accessToken?: string };
    expect(body.error).toBe("ACCOUNT_BLOCKED");
    expect(body.message).toBe("Аккаунт заблокирован");
    expect(body.accessToken).toBeUndefined();
    expect(res.headers.getSetCookie().some((cookie) =>
      cookie.startsWith("sb-conditera-auth-token=;") && cookie.includes("Max-Age=0")
    )).toBe(true);
  });

  it("активный профиль → 200 с нативным GoTrue access token и актуальными ролями", async () => {
    const res = await sessionReq(true);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      user: { id: string; name: string; roles: string[] };
      accessToken: string;
      sessionMode: string;
    };
    expect(body.user.id).toBe(USER_ID);
    expect(body.user.name).toBe("Ольга Демо");
    expect(body.user.roles).toEqual(["CUSTOMER"]);
    expect(body.accessToken).toBe(ACCESS_TOKEN);
    expect(body.sessionMode).toBe("gotrue");
  });

  it("без GoTrue cookie → 200 { user: null }", async () => {
    const res = await sessionReq(false);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: unknown }).user).toBeNull();
  });
});