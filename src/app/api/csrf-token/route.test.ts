import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/csrf-token", () => {
  it("keeps the double-submit cookie available to HTTP loopback E2E", async () => {
    const response = await GET(new NextRequest("http://127.0.0.1:3000/api/csrf-token"));
    const cookie = response.headers.get("set-cookie") || "";
    const { token } = await response.json() as { token: string };

    expect(response.status).toBe(200);
    expect(token).toBeTruthy();
    expect(cookie).toContain("csrf_token=" + token);
    expect(cookie).toContain("HttpOnly");
    expect(cookie.toLowerCase()).toContain("samesite=lax");
    expect(cookie).not.toContain("Secure");
  });

  it("marks the cookie Secure for direct HTTPS requests", async () => {
    const response = await GET(new NextRequest("https://conditera.ru/api/csrf-token"));
    expect(response.headers.get("set-cookie")).toContain("Secure");
  });

  it("honours the reverse proxy HTTPS scheme", async () => {
    const response = await GET(new NextRequest("http://web:3000/api/csrf-token", {
      headers: { "x-forwarded-proto": "https" },
    }));
    expect(response.headers.get("set-cookie")).toContain("Secure");
  });
});