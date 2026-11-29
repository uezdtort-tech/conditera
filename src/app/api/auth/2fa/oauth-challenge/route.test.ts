import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

describe("OAuth 2FA challenge handoff", () => {
  it("returns the short-lived challenge and expires its HttpOnly cookie", async () => {
    const request = new NextRequest("https://conditera.test/api/auth/2fa/oauth-challenge", {
      headers: { cookie: "conditera_tfa_challenge=signed-short-lived-challenge" },
    });

    const response = await GET(request);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      tfaRequired: true,
      tfaTempToken: "signed-short-lived-challenge",
    });
    const expiredCookie = response.cookies.get("conditera_tfa_challenge");
    expect(expiredCookie?.value).toBe("");
    expect(expiredCookie?.httpOnly).toBe(true);
    expect(expiredCookie?.maxAge).toBe(0);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("does not return a challenge when the cookie is absent", async () => {
    const request = new NextRequest("https://conditera.test/api/auth/2fa/oauth-challenge");

    const response = await GET(request);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("отсутствует"),
    });
  });
});
