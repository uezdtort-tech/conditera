import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const USER_ID = "11111111-1111-4111-8111-111111111106";
const mocks = vi.hoisted(() => ({
  getUserFromRequest: vi.fn(),
  signInWithPassword: vi.fn(),
  updateUser: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getUserFromRequest: mocks.getUserFromRequest,
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseAuthProbeClient: () => ({
    auth: {
      signInWithPassword: mocks.signInWithPassword,
      updateUser: mocks.updateUser,
      signOut: mocks.signOut,
    },
  }),
}));

import { POST } from "./route";

function request(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://localhost/api/profile/email", {
    method: "POST",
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
  mocks.signInWithPassword.mockResolvedValue({
    data: { user: { id: USER_ID }, session: { access_token: "probe-token" } },
    error: null,
  });
  mocks.updateUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
  mocks.signOut.mockResolvedValue({ error: null });
});

describe("POST /api/profile/email — GoTrue confirmation lifecycle", () => {
  it("requests email change through GoTrue and waits for confirmation", async () => {
    const response = await POST(request({ newEmail: "New.Address@example.com", password: "current-password" }));
    expect(response.status).toBe(202);
    const body = await response.json() as { success: boolean; pendingConfirmation: boolean; pendingEmail: string };
    expect(body).toMatchObject({
      success: true,
      pendingConfirmation: true,
      pendingEmail: "new.address@example.com",
    });
    expect(mocks.signInWithPassword).toHaveBeenCalledWith({
      email: "customer@demo.ru",
      password: "current-password",
    });
    expect(mocks.updateUser).toHaveBeenCalledWith({ email: "new.address@example.com" });
  });

  it("rejects a wrong password and does not request an email change", async () => {
    mocks.signInWithPassword.mockResolvedValue({
      data: { user: null, session: null },
      error: { message: "Invalid login credentials" },
    });
    const response = await POST(request({ newEmail: "new@example.com", password: "wrong" }));
    expect(response.status).toBe(403);
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });
});
