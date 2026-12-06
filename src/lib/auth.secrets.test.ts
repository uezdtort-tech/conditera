import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: {} }));

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of ["NEXT_PHASE", "JWT_SECRET", "JWT_REFRESH_SECRET", "AUTH_SECRET", "AUTH_REFRESH_SECRET"]) {
    const value = ORIGINAL_ENV[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.resetModules();
});

describe("JWT production secret contract", () => {
  it("does not accept AUTH_SECRET as a substitute for JWT_SECRET", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.NEXT_PHASE = "phase-production-server";
    delete process.env.JWT_SECRET;
    process.env.AUTH_SECRET = "a".repeat(64);
    process.env.JWT_REFRESH_SECRET = "b".repeat(64);

    await expect(import("./auth")).rejects.toThrow(/JWT_SECRET/);
  });

  it("does not require a local refresh secret because GoTrue issues refresh tokens", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.NEXT_PHASE = "phase-production-server";
    process.env.JWT_SECRET = "a".repeat(64);
    delete process.env.JWT_REFRESH_SECRET;
    process.env.AUTH_REFRESH_SECRET = "b".repeat(64);

    await expect(import("./auth")).resolves.toBeDefined();
  });

  it("ignores legacy app refresh-secret reuse because refresh tokens are GoTrue-owned", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.NEXT_PHASE = "phase-production-server";
    process.env.JWT_SECRET = "a".repeat(64);
    process.env.JWT_REFRESH_SECRET = "a".repeat(64);

    await expect(import("./auth")).resolves.toBeDefined();
  });
});
