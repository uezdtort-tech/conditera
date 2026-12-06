// @vitest-environment node

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";

type QueryResult = {
  data: unknown;
  error: { message: string } | null;
};

const mocked = vi.hoisted(() => ({
  results: [] as QueryResult[],
  from: vi.fn(),
}));

vi.mock("@/lib/session-registry", () => ({ isUserSessionActive: vi.fn(async () => true) }));

vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocked.from,
  },
}));

let auth: typeof import("@/lib/auth");

beforeAll(async () => {
  process.env.JWT_SECRET = "unit-test-jwt-secret-at-least-32-characters";

  mocked.from.mockImplementation((table: string) => {
    const result = table === "user_sessions"
      ? { data: { auth_method: "password" }, error: null }
      : mocked.results.shift() ?? { data: null, error: null };
    const query: Record<string, unknown> = {};
    query.select = () => query;
    query.eq = () => query;
    query.is = () => query;
    query.maybeSingle = () => Promise.resolve(result);
    query.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject);
    return query;
  });

  auth = await import("@/lib/auth");
});

beforeEach(() => {
  mocked.results = [];
  mocked.from.mockClear();
});

describe("getUserFromRequest — серверная проверка актуального состояния учётной записи", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  async function requestWithToken() {
    const token = await new SignJWT({
      sub: userId,
      session_id: "22222222-2222-4222-8222-222222222222",
      role: "authenticated",
      email: "stale-token@example.test",
      name: "Устаревшее имя",
      roles: ["SUPER_ADMIN"],
      accountType: "legal",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(userId)
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
    return new Request("https://conditera.test/api/private", {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  it("не принимает cookie другого Supabase project", async () => {
    const token = await new SignJWT({
      sub: userId,
      session_id: "22222222-2222-4222-8222-222222222222",
      role: "authenticated",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(userId)
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
    const request = new Request("https://conditera.test/api/private", {
      headers: {
        cookie: `sb-another-project-auth-token=${encodeURIComponent(JSON.stringify({
          access_token: token,
          refresh_token: "unused",
        }))}`,
      },
    });

    await expect(auth.getUserFromRequest(request)).resolves.toBeNull();
    expect(mocked.from).not.toHaveBeenCalled();
  });

  it("отклоняет legacy app-JWT без GoTrue session_id до обращения к БД", async () => {
    const legacyToken = await new SignJWT({
      userId,
      sid: "legacy-session",
      role: "authenticated",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(userId)
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
    const request = new Request("https://conditera.test/api/private", {
      headers: { Authorization: `Bearer ${legacyToken}` },
    });

    await expect(auth.getUserFromRequest(request)).resolves.toBeNull();
    expect(mocked.from).not.toHaveBeenCalled();
  });

  it("возвращает профиль и роли из БД, игнорируя устаревшие claims JWT", async () => {
    mocked.results.push(
      {
        data: {
          id: userId,
          is_blocked: false,
          deleted_at: null,
          name: "Актуальное имя",
          email: "current@example.test",
          account_type: "individual",
        },
        error: null,
      },
      { data: [{ role: "CUSTOMER" }], error: null }
    );

    const user = await auth.getUserFromRequest(await requestWithToken());

    expect(user).toMatchObject({
      id: userId,
      userId,
      name: "Актуальное имя",
      email: "current@example.test",
      roles: ["CUSTOMER"],
      accountType: "individual",
    });
    expect(mocked.from.mock.calls.map(([table]) => table)).toEqual([
      "user_sessions",
      "profiles",
      "user_roles",
    ]);
  });

  it("отклоняет JWT, если профиль отсутствует", async () => {
    mocked.results.push({ data: null, error: null });

    await expect(auth.getUserFromRequest(await requestWithToken())).resolves.toBeNull();
    expect(mocked.from.mock.calls.map(([table]) => table)).toEqual(["user_sessions", "profiles"]);
  });

  it("отклоняет запрос при ошибке чтения профиля", async () => {
    mocked.results.push({ data: null, error: { message: "database unavailable" } });

    await expect(auth.getUserFromRequest(await requestWithToken())).resolves.toBeNull();
    expect(mocked.from.mock.calls.map(([table]) => table)).toEqual(["user_sessions", "profiles"]);
  });

  it("отклоняет пользователя с удалённым профилем", async () => {
    mocked.results.push({
      data: {
        id: userId,
        is_blocked: false,
        deleted_at: "2026-11-18T00:00:00.000Z",
        name: "Удалённый пользователь",
        email: "deleted@example.test",
        account_type: "individual",
      },
      error: null,
    });

    await expect(auth.getUserFromRequest(await requestWithToken())).resolves.toBeNull();
    expect(mocked.from.mock.calls.map(([table]) => table)).toEqual(["user_sessions", "profiles"]);
  });

  it("отклоняет заблокированного пользователя", async () => {
    mocked.results.push({
      data: {
        id: userId,
        is_blocked: true,
        name: "Заблокированный",
        email: "blocked@example.test",
        account_type: "individual",
      },
      error: null,
    });

    await expect(auth.getUserFromRequest(await requestWithToken())).resolves.toBeNull();
    expect(mocked.from.mock.calls.map(([table]) => table)).toEqual(["user_sessions", "profiles"]);
  });

  it("отклоняет запрос при ошибке загрузки актуальных ролей", async () => {
    mocked.results.push(
      {
        data: {
          id: userId,
          is_blocked: false,
          deleted_at: null,
          name: "Пользователь",
          email: "user@example.test",
          account_type: "individual",
        },
        error: null,
      },
      { data: null, error: { message: "role lookup failed" } }
    );

    await expect(auth.getUserFromRequest(await requestWithToken())).resolves.toBeNull();
    expect(mocked.from.mock.calls.map(([table]) => table)).toEqual([
      "user_sessions",
      "profiles",
      "user_roles",
    ]);
  });
});