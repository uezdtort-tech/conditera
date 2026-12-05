import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getUserFromRequest: vi.fn(),
  verifyAccessToken: vi.fn(),
  isUserSessionActive: vi.fn(),
  revokeAllUserSessions: vi.fn(),
  getSessionTokensFromRequest: vi.fn(),
  setSession: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getUserFromRequest: mocks.getUserFromRequest,
  verifyAccessToken: mocks.verifyAccessToken,
}));
vi.mock("@/lib/session-registry", () => ({
  isUserSessionActive: mocks.isUserSessionActive,
  revokeAllUserSessions: mocks.revokeAllUserSessions,
}));
vi.mock("@/lib/session-cookies", () => ({
  getSessionTokensFromRequest: mocks.getSessionTokensFromRequest,
}));
vi.mock("@/lib/supabase/url", () => ({
  resolveSupabaseServerUrl: () => "http://supabase-runtime:8000",
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: {
      setSession: mocks.setSession,
      signOut: mocks.signOut,
    },
  }),
}));

import { DELETE } from "./route";

const USER_ID = "11111111-1111-4111-8111-111111111106";
const CURRENT_SESSION_ID = "22222222-2222-4222-8222-222222222201";
const OTHER_SESSION_ID = "33333333-3333-4333-8333-333333333301";

function request(sessionId: string) {
  return new NextRequest(`http://localhost/api/auth/sessions/${sessionId}`, {
    method: "DELETE",
    headers: { authorization: "Bearer test-access-token" },
  });
}

function context(sessionId: string) {
  return { params: Promise.resolve({ sessionId }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  mocks.getUserFromRequest.mockResolvedValue({ id: USER_ID });
  mocks.verifyAccessToken.mockResolvedValue({ sub: USER_ID, session_id: CURRENT_SESSION_ID });
  mocks.getSessionTokensFromRequest.mockReturnValue({
    access_token: "test-access-token",
    refresh_token: "test-refresh-token",
  });
  mocks.isUserSessionActive.mockResolvedValue(true);
  mocks.setSession.mockResolvedValue({ error: null });
  mocks.signOut.mockResolvedValue({ error: null });
  mocks.revokeAllUserSessions.mockResolvedValue(1);
});

describe("DELETE /api/auth/sessions/[sessionId]", () => {
  it("requires an authenticated user", async () => {
    mocks.getUserFromRequest.mockResolvedValueOnce(null);
    const response = await DELETE(request(OTHER_SESSION_ID), context(OTHER_SESSION_ID));
    expect(response.status).toBe(401);
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.revokeAllUserSessions).not.toHaveBeenCalled();
  });

  it("requires a verified active session belonging to the user", async () => {
    mocks.verifyAccessToken.mockResolvedValueOnce(null);
    const response = await DELETE(request(OTHER_SESSION_ID), context(OTHER_SESSION_ID));
    expect(response.status).toBe(401);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("rejects malformed session identifiers", async () => {
    const response = await DELETE(request("bad-id"), context("bad-id"));
    expect(response.status).toBe(400);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("does not allow revoking the current session through device management", async () => {
    const response = await DELETE(request(CURRENT_SESSION_ID), context(CURRENT_SESSION_ID));
    expect(response.status).toBe(409);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("revokes other native GoTrue sessions and mirrors the revocation in the registry", async () => {
    const response = await DELETE(request(OTHER_SESSION_ID), context(OTHER_SESSION_ID));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      revoked: OTHER_SESSION_ID,
      scope: "others",
      message: "Все остальные сеансы завершены",
    });
    expect(mocks.isUserSessionActive).toHaveBeenCalledWith(OTHER_SESSION_ID, USER_ID);
    expect(mocks.setSession).toHaveBeenCalledWith({
      access_token: "test-access-token",
      refresh_token: "test-refresh-token",
    });
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: "others" });
    expect(mocks.revokeAllUserSessions).toHaveBeenCalledWith(
      USER_ID,
      CURRENT_SESSION_ID,
      "user_revoked_session",
    );
  });

  it("does not report success when GoTrue cannot revoke other sessions", async () => {
    mocks.signOut.mockResolvedValueOnce({ error: { message: "provider unavailable" } });
    const response = await DELETE(request(OTHER_SESSION_ID), context(OTHER_SESSION_ID));
    expect(response.status).toBe(503);
    expect(mocks.revokeAllUserSessions).not.toHaveBeenCalled();
  });

  it("returns 404 when the requested session is not active for the user", async () => {
    mocks.isUserSessionActive.mockResolvedValueOnce(false);
    const response = await DELETE(request(OTHER_SESSION_ID), context(OTHER_SESSION_ID));
    expect(response.status).toBe(404);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
});