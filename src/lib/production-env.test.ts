import { describe, expect, it } from "vitest";
import { assertProductionEnvironment } from "./production-env";

function validEnv(): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    NEXT_PUBLIC_APP_URL: "https://conditera.ru",
    NEXT_PUBLIC_SUPABASE_URL: "https://supabase.conditera.ru",
    SUPABASE_INTERNAL_URL: "http://supabase-runtime:8000",
    DATABASE_URL: "postgresql://app:long-random-password-123456@db:5432/postgres",
    DIRECT_DATABASE_URL: "postgresql://app:long-random-password-123456@db:5432/postgres",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "a".repeat(48),
    SUPABASE_SERVICE_ROLE_KEY: "b".repeat(48),
    JWT_SECRET: "c".repeat(64),
    TFA_ENCRYPTION_KEY: "e".repeat(64),
    CRON_SECRET: "f".repeat(32),
    SMTP_HOST: "smtp.conditera.test",
    SMTP_USER: "noreply@conditera.test",
    SMTP_PASSWORD: "smtp-password-".padEnd(32, "x"),
    SMTP_FROM: "noreply@conditera.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "true",
    YOOKASSA_SHOP_ID: "123456",
    YOOKASSA_SECRET_KEY: "live_test_secret_key_123456789",
    EXTERNAL_YANDEX_ENABLED: "false",
    EXTERNAL_GOOGLE_ENABLED: "false",
    EXTERNAL_VK_ENABLED: "false",
    YANDEX_CLIENT_ID: "yandex-client-id",
    YANDEX_OAUTH_REDIRECT: "https://conditera.ru/api/auth/oauth/yandex/callback",
    YANDEX_CLIENT_SECRET: "yandex-client-secret",
  };
}

describe("assertProductionEnvironment", () => {
  it("accepts a complete production environment", () => {
    expect(() => assertProductionEnvironment(validEnv())).not.toThrow();
  });

  it("does not enforce production secrets during Next.js production build", () => {
    expect(() => assertProductionEnvironment({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build" })).not.toThrow();
  });

  it("does not enforce production secrets in development", () => {
    expect(() => assertProductionEnvironment({ NODE_ENV: "development" })).not.toThrow();
  });

  it.each([
    "JWT_SECRET",
    "TFA_ENCRYPTION_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "DATABASE_URL",
    "DIRECT_DATABASE_URL",
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_INTERNAL_URL",
    "NEXT_PUBLIC_APP_URL",
    "CRON_SECRET",
    "SMTP_HOST",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "SMTP_FROM",
    "SMTP_PORT",
    "SMTP_SECURE",
    "YOOKASSA_SHOP_ID",
    "YOOKASSA_SECRET_KEY",
    "YANDEX_CLIENT_ID",
    "YANDEX_OAUTH_REDIRECT",
    "EXTERNAL_YANDEX_ENABLED",
    "EXTERNAL_GOOGLE_ENABLED",
    "EXTERNAL_VK_ENABLED",
  ])("rejects a missing required variable: %s", (name) => {
    const env = validEnv();
    delete env[name];
    expect(() => assertProductionEnvironment(env)).toThrow(new RegExp(name));
  });

  it("allows a public Yandex OAuth client without a client secret", () => {
    const env = validEnv();
    delete env.YANDEX_CLIENT_SECRET;
    expect(() => assertProductionEnvironment(env)).not.toThrow();
  });

  it("rejects a Yandex OAuth callback that does not match the public app URL", () => {
    const env = validEnv();
    env.YANDEX_OAUTH_REDIRECT = "https://attacker.example/callback";
    expect(() => assertProductionEnvironment(env)).toThrow(/YANDEX_OAUTH_REDIRECT/);
  });

  it("keeps GoTrue external OAuth providers disabled for custom PKCE callback routes", () => {
    for (const name of ["EXTERNAL_YANDEX_ENABLED", "EXTERNAL_GOOGLE_ENABLED", "EXTERNAL_VK_ENABLED"]) {
      const env = validEnv();
      env[name] = "true";
      expect(() => assertProductionEnvironment(env)).toThrow(new RegExp(name));
    }
  });

  it("requires CRON_SECRET to be independent from JWT and TFA keys", () => {
    const env = validEnv();
    env.CRON_SECRET = env.JWT_SECRET;
    expect(() => assertProductionEnvironment(env)).toThrow(/CRON_SECRET/);
  });

  it("rejects placeholder payment and SMTP credentials", () => {
    const env = validEnv();
    env.YOOKASSA_SECRET_KEY = "CHANGE_ME_YOOKASSA";
    expect(() => assertProductionEnvironment(env)).toThrow(/YOOKASSA_SECRET_KEY/);
  });

  it("rejects placeholder secrets", () => {
    const env = validEnv();
    env.TFA_ENCRYPTION_KEY = "CHANGE_ME_USE_openssl_rand_hex_32";
    expect(() => assertProductionEnvironment(env)).toThrow(/TFA_ENCRYPTION_KEY/);
  });

  it("requires the TOTP encryption key to be independent from the GoTrue JWT secret", () => {
    const env = validEnv();
    env.TFA_ENCRYPTION_KEY = env.JWT_SECRET;
    expect(() => assertProductionEnvironment(env)).toThrow(/TFA_ENCRYPTION_KEY/);
  });

  it("rejects a placeholder password embedded in DATABASE_URL", () => {
    const env = validEnv();
    env.DATABASE_URL = "postgresql://app:CHANGE_ME_STRONG_PASSWORD@db:5432/postgres";
    expect(() => assertProductionEnvironment(env)).toThrow(/Пароль в DATABASE_URL/);
  });

  it("rejects a weak database password", () => {
    const env = validEnv();
    env.DATABASE_URL = "postgresql://app:short@db:5432/postgres";
    expect(() => assertProductionEnvironment(env)).toThrow(/Пароль в DATABASE_URL/);
  });

  it("allows CI E2E payment and email stubs without live SMTP or YooKassa secrets", () => {
    const env = validEnv();
    env.CI = "true";
    env.E2E_PAYMENT_STUB_ENABLED = "true";
    env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:3000";
    env.YANDEX_OAUTH_REDIRECT = "http://localhost:3000/api/auth/oauth/yandex/callback";
    env.DATABASE_URL = "postgresql://postgres@127.0.0.1:54329/conditera";
    env.DIRECT_DATABASE_URL = env.DATABASE_URL;
    delete env.SMTP_HOST;
    delete env.SMTP_USER;
    delete env.SMTP_PASSWORD;
    delete env.SMTP_FROM;
    delete env.SMTP_PORT;
    delete env.SMTP_SECURE;
    delete env.YOOKASSA_SHOP_ID;
    delete env.YOOKASSA_SECRET_KEY;
    expect(() => assertProductionEnvironment(env)).not.toThrow();
  });

  it("does not allow public HTTP URLs even when the CI E2E payment stub is enabled", () => {
    const env = validEnv();
    env.CI = "true";
    env.E2E_PAYMENT_STUB_ENABLED = "true";
    env.NEXT_PUBLIC_APP_URL = "http://conditera.ru";
    expect(() => assertProductionEnvironment(env)).toThrow(/HTTPS/);
  });

  it("requires HTTPS public URLs", () => {
    const env = validEnv();
    env.NEXT_PUBLIC_APP_URL = "http://conditera.ru";
    expect(() => assertProductionEnvironment(env)).toThrow(/HTTPS/);
  });
});
