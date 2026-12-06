import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const USER_ID = "11111111-1111-4111-8111-111111111107";

const mocks = vi.hoisted(() => ({
  getUserFromRequest: vi.fn(),
  signInWithPassword: vi.fn(),
  probeSignOut: vi.fn(),
  probeGetUser: vi.fn(),
  probeGetSession: vi.fn(),
  updateUser: vi.fn(),
  findExistingEmail: vi.fn(),
  createServerClient: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getUserFromRequest: mocks.getUserFromRequest,
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseAuthProbeClient: () => ({
    auth: {
      signInWithPassword: mocks.signInWithPassword,
      signOut: mocks.probeSignOut,
      getUser: mocks.probeGetUser,
      getSession: mocks.probeGetSession,
    },
  }),
}));
vi.mock("@/lib/supabase/url", () => ({
  resolveSupabaseServerUrl: () => "http://127.0.0.1:8000",
  SUPABASE_COOKIE_NAME: "sb-conditera-auth-token",
}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        eq: () => ({
          neq: () => ({
            maybeSingle: mocks.findExistingEmail,
          }),
        }),
      }),
    }),
  },
}));
vi.mock("@supabase/ssr", () => ({
  createServerClient: mocks.createServerClient,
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
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
  mocks.getUserFromRequest.mockResolvedValue({
    id: USER_ID,
    email: "customer@demo.ru",
    roles: ["CUSTOMER"],
    accountType: "individual",
  });
  mocks.findExistingEmail.mockResolvedValue({ data: null, error: null });
  mocks.signInWithPassword.mockResolvedValue({
    data: { user: { id: USER_ID }, session: { access_token: "probe-token" } },
    error: null,
  });
  mocks.probeSignOut.mockResolvedValue({ error: null });
  mocks.probeGetUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
  mocks.probeGetSession.mockResolvedValue({ data: { session: { access_token: "probe-token" } }, error: null });
  mocks.updateUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
  mocks.createServerClient.mockImplementation(() => ({
    auth: { updateUser: mocks.updateUser },
  }));
});

describe("POST /api/profile/email — confirmed GoTrue email change", () => {
  it("requires the current password and requests a confirmation link through the active GoTrue session", async () => {
    const response = await POST(request({ newEmail: " New.Address@Example.com ", password: "current-password" }));

    expect(response.status).toBe(200);
    const body = await response.json() as { success: boolean; confirmationRequired: boolean };
    expect(body.success).toBe(true);
    expect(body.confirmationRequired).toBe(true);
    expect(mocks.signInWithPassword).toHaveBeenCalledWith({
      email: "customer@demo.ru",
      password: "current-password",
    });
    expect(mocks.probeSignOut).toHaveBeenCalledWith({ scope: "local" });
    expect(mocks.updateUser).toHaveBeenCalledWith(
      { email: "new.address@example.com" },
      { emailRedirectTo: expect.stringContaining("flow=magic") },
    );
  });

  it("rejects a password that authenticates a different GoTrue user", async () => {
    mocks.probeGetUser.mockResolvedValue({
      data: { user: { id: "22222222-2222-4222-8222-222222222222" } },
      error: null,
    });

    const response = await POST(request({ newEmail: "new@example.com", password: "current-password" }));

    expect(response.status).toBe(403);
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it("rejects an email already assigned to another profile", async () => {
    mocks.findExistingEmail.mockResolvedValue({ data: { id: "another-user" }, error: null });

    const response = await POST(request({ newEmail: "taken@example.com", password: "current-password" }));

    expect(response.status).toBe(409);
    expect(mocks.signInWithPassword).not.toHaveBeenCalled();
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });
});
