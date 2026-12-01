import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const USER_ID = "11111111-1111-4111-8111-111111111106";

const mocks = vi.hoisted(() => ({
  getUserFromRequest: vi.fn(),
  verifyAccessToken: vi.fn(),
  getSessionTokensFromRequest: vi.fn(),
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
  adminSignOut: vi.fn(),
  updateUserById: vi.fn(),
  profileUpdate: vi.fn(),
  revokeAllUserSessions: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getUserFromRequest: mocks.getUserFromRequest,
  verifyAccessToken: mocks.verifyAccessToken,
}));
vi.mock("@/lib/session-cookies", () => ({
  getSessionTokensFromRequest: mocks.getSessionTokensFromRequest,
  clearSessionCookies: (response: Response) => response,
}));
vi.mock("@/lib/session-registry", () => ({
  revokeAllUserSessions: mocks.revokeAllUserSessions,
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseAuthProbeClient: () => ({
    auth: {
      signInWithPassword: mocks.signInWithPassword,
      signOut: mocks.signOut,
    },
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    auth: { admin: { updateUserById: mocks.updateUserById, signOut: mocks.adminSignOut } },
    from: () => ({
      update: () => ({
        eq: mocks.profileUpdate,
      }),
    }),
  },
}));

import { PATCH } from "./route";

function request(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://localhost/api/profile/password", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUserFromRequest.mockResolvedValue({
    id: USER_ID,
    email: "customer@demo.ru",
    roles: ["CUSTOMER"],
    accountType: "individual",
  });
  mocks.getSessionTokensFromRequest.mockReturnValue({
    access_token: "native-access",
    refresh_token: "native-refresh",
  });
  mocks.verifyAccessToken.mockResolvedValue({ sub: USER_ID, session_id: "22222222-2222-4222-8222-222222222222" });
  mocks.signInWithPassword.mockResolvedValue({
    data: { user: { id: USER_ID }, session: { access_token: "probe-token" } },
    error: null,
  });
  mocks.updateUserById.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
  mocks.profileUpdate.mockResolvedValue({ error: null });
  mocks.signOut.mockResolvedValue({ error: null });
  mocks.adminSignOut.mockResolvedValue({ data: null, error: null });
  mocks.revokeAllUserSessions.mockResolvedValue(1);
});

describe("PATCH /api/profile/password — GoTrue-only password lifecycle", () => {
  it("verifies old password in GoTrue, updates GoTrue, clears legacy hash and revokes sessions", async () => {
    const response = await PATCH(request({ oldPassword: "old-password", newPassword: "new-password-123" }));
    expect(response.status).toBe(200);
    const body = await response.json() as { success: boolean; reauthRequired: boolean; authProvider: string };
    expect(body).toEqual({ success: true, authProvider: "supabase-gotrue", reauthRequired: true });
    expect(mocks.signInWithPassword).toHaveBeenCalledWith({ email: "customer@demo.ru", password: "old-password" });
    expect(mocks.updateUserById).toHaveBeenCalledWith(USER_ID, { password: "new-password-123" });
    expect(mocks.profileUpdate).toHaveBeenCalledWith("id", USER_ID);
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(mocks.adminSignOut).toHaveBeenCalledWith("native-access", "global");
    expect(mocks.revokeAllUserSessions).toHaveBeenCalledWith(USER_ID, undefined, "password_changed");
  });

  it("rejects a wrong old password without changing GoTrue", async () => {
    mocks.signInWithPassword.mockResolvedValue({
      data: { user: null, session: null },
      error: { message: "Invalid login credentials" },
    });
    const response = await PATCH(request({ oldPassword: "wrong", newPassword: "new-password-123" }));
    expect(response.status).toBe(403);
    expect(mocks.updateUserById).not.toHaveBeenCalled();
    expect(mocks.revokeAllUserSessions).not.toHaveBeenCalled();
  });
});
