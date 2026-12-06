import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
  getSessionTokensFromRequest: vi.fn(),
  revokeUserSession: vi.fn(),
  setSession: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  verifyAccessToken: mocks.verifyAccessToken,
}));
vi.mock("@/lib/session-cookies", () => ({
  getSessionTokensFromRequest: mocks.getSessionTokensFromRequest,
  clearSessionCookies: (response: unknown) => response,
}));
vi.mock("@/lib/session-registry", () => ({
  revokeUserSession: mocks.revokeUserSession,
}));
vi.mock("@/lib/supabase/url", () => ({
  resolveSupabaseServerUrl: () => "http://supabase.test",
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: {
      setSession: mocks.setSession,
      signOut: mocks.signOut,
    },
  }),
}));

import { POST } from "./route";

const USER_ID = "11111111-1111-4111-8111-111111111101";
const SESSION_ID = "22222222-2222-4222-8222-222222222201";

function request() {
  return new NextRequest("http://localhost/api/auth/logout", {
    method: "POST",
    headers: { authorization: "Bearer test-access-token" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  mocks.verifyAccessToken.mockResolvedValue({ sub: USER_ID, session_id: SESSION_ID });
  mocks.getSessionTokensFromRequest.mockReturnValue({
    access_token: "test-access-token",
    refresh_token: "test-refresh-token",
  });
  mocks.setSession.mockResolvedValue({ error: null });
  mocks.signOut.mockResolvedValue({ error: null });
  mocks.revokeUserSession.mockResolvedValue(true);
});

describe("POST /api/auth/logout", () => {
  it("strips Bearer prefix, ends the matching GoTrue session and revokes its registry row", async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.verifyAccessToken).toHaveBeenCalledWith("test-access-token");
    expect(mocks.setSession).toHaveBeenCalledWith({
      access_token: "test-access-token",
      refresh_token: "test-refresh-token",
    });
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(mocks.revokeUserSession).toHaveBeenCalledWith(SESSION_ID, USER_ID, "user_logout");
  });

  it("fails closed when the refresh cookie is missing instead of silently clearing local cookies", async () => {
    mocks.getSessionTokensFromRequest.mockReturnValueOnce({
      access_token: "test-access-token",
      refresh_token: "",
    });

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.revokeUserSession).not.toHaveBeenCalled();
  });

  it("does not revoke the registry when GoTrue refuses to sign out", async () => {
    mocks.signOut.mockResolvedValueOnce({ error: { message: "provider unavailable" } });

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(mocks.revokeUserSession).not.toHaveBeenCalled();
  });
});