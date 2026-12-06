#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { validateProductionEnv } from "./production-env-preflight.mjs";

const production = {
  DOMAIN: "conditera.ru", NODE_ENV: "production", PAYMENT_MODE: "STUB", NEXT_PUBLIC_APP_URL: "https://conditera.ru",
  NEXT_PUBLIC_SUPABASE_URL: "https://conditera.ru/api", SUPABASE_INTERNAL_URL: "http://supabase-runtime:8000", NEXT_PUBLIC_SUPABASE_ANON_KEY: "a".repeat(64),
  SUPABASE_SERVICE_ROLE_KEY: "s".repeat(64), POSTGRES_PASSWORD: "p".repeat(64),
  MEILI_URL: "http://meilisearch:7700", MEILI_MASTER_KEY: "m".repeat(64),
  SMTP_HOST: "mail.conditera.ru", SMTP_PORT: "465", SMTP_USER: "noreply@conditera.ru",
  SMTP_PASSWORD: "smtp-password-".repeat(3), SMTP_FROM: "noreply@conditera.ru", SMTP_TLS_REJECT_UNAUTHORIZED: "true",
  JWT_SECRET: "j".repeat(64), JWT_REFRESH_SECRET: "r".repeat(64), TFA_ENCRYPTION_KEY: "t".repeat(64),
  IP_HASH_SALT: "i".repeat(64), CRON_SECRET: "c".repeat(64), BOT_SECRET: "b".repeat(64),
  TELEGRAM_WEBHOOK_SECRET: "w".repeat(64), TELEGRAM_BOT_TOKEN: "123456:" + "T".repeat(32), TELEGRAM_CHANNEL_ID: "-1001234567890",
  N8N_ADMIN_EMAIL: "admin@conditera.ru", N8N_ADMIN_PASSWORD: "N8n-Owner-Password-2026-" + "x".repeat(40), N8N_ENCRYPTION_KEY: "e".repeat(32),
  N8N_WEBHOOK_SECRET: "h".repeat(64), N8N_WEBHOOK_URL: "https://conditera.ru/n8n/",
  BACKUP_RESTORE_PASSWORD: createHash("sha256").update("conditera-ci-restore-password-fixture").digest("hex"),
  BACKUP_S3_ENDPOINT: "https://s3.eu-central-1.amazonaws.com",
  BACKUP_S3_BUCKET: "conditera-production-backups",
  BACKUP_S3_ACCESS_KEY_ID: "AKIA" + createHash("sha256").update("conditera-ci-access-key-fixture").digest("hex").slice(0, 16).toUpperCase(),
  BACKUP_S3_SECRET_ACCESS_KEY: createHash("sha256").update("conditera-ci-secret-key-fixture").digest("hex"),
  VAPID_PUBLIC_KEY: Buffer.from("046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5", "hex").toString("base64url"),
  VAPID_PRIVATE_KEY: Buffer.from("01".repeat(32), "hex").toString("base64url"),
  EXTERNAL_YANDEX_ENABLED: "false", EXTERNAL_GOOGLE_ENABLED: "false", EXTERNAL_VK_ENABLED: "false",
  YANDEX_CLIENT_ID: "yandex-client-id", YANDEX_CLIENT_SECRET: "Y".repeat(64),
  YANDEX_OAUTH_REDIRECT: "https://conditera.ru/api/auth/oauth/yandex/callback",
  GOOGLE_CLIENT_ID: "google-client-id", GOOGLE_CLIENT_SECRET: "G".repeat(64),
  GOOGLE_OAUTH_REDIRECT: "https://conditera.ru/api/auth/oauth/google/callback",
  VK_CLIENT_ID: "vk-client-id", VK_CLIENT_SECRET: "V".repeat(64),
  VK_OAUTH_REDIRECT: "https://conditera.ru/api/auth/oauth/vk/callback",
  LLM_PROVIDER: "ollama", LLM_MODEL: "qwen2.5:7b", LLM_API_BASE: "http://host.docker.internal:11434/v1",
};
const runtime = {
  APP_DATABASE_PASSWORD: "a".repeat(64), BACKUP_DATABASE_PASSWORD: "d".repeat(64),
  SUPABASE_SECRET_KEY_BASE: "b".repeat(64), PG_META_CRYPTO_KEY: "c".repeat(32),
  REALTIME_DB_ENC_KEY: "d".repeat(16), REALTIME_DB_ENC_KEY_GCM: "e".repeat(32),
};
const temp = mkdtempSync(join(tmpdir(), "conditera-production-env-test-"));
const productionPath = join(temp, ".env.production");
const runtimePath = join(temp, ".env.supabase-runtime");
function writeEnv(path, values) {
  writeFileSync(path, Object.entries(values).map(([key, value]) => key + "=" + value).join("\n") + "\n");
}
function getErrors(productionOverrides = {}, runtimeValues = runtime) {
  writeEnv(productionPath, { ...production, ...productionOverrides });
  writeEnv(runtimePath, runtimeValues);
  return validateProductionEnv(productionPath, runtimePath);
}
try {
  assert.deepEqual(getErrors(), [], "A complete valid production configuration must pass");
  assert.ok(getErrors({ EXTERNAL_VK_ENABLED: "true" }).some((error) => error.includes("EXTERNAL_VK_ENABLED")));
  assert.ok(getErrors({ EXTERNAL_GOOGLE_ENABLED: "true" }).some((error) => error.includes("EXTERNAL_GOOGLE_ENABLED")));
  assert.ok(getErrors({ EXTERNAL_YANDEX_ENABLED: "true" }).some((error) => error.includes("EXTERNAL_YANDEX_ENABLED")));
  assert.ok(getErrors({ GOOGLE_CLIENT_SECRET: "" }).some((error) => error.includes("GOOGLE_CLIENT_SECRET")));
  assert.ok(getErrors({ TELEGRAM_CHANNEL_ID: "" }).some((error) => error.includes("TELEGRAM_CHANNEL_ID")));
  assert.deepEqual(getErrors({ PAYMENT_MODE: "STUB", YOOKASSA_SHOP_ID: "", YOOKASSA_SECRET_KEY: "" }), [], "STUB mode must keep the marketplace available without provider credentials");
  assert.ok(getErrors({ PAYMENT_MODE: "YOOKASSA", YOOKASSA_SHOP_ID: "", YOOKASSA_SECRET_KEY: "" }).some((error) => error.includes("YOOKASSA_SHOP_ID")));
  assert.ok(getErrors({ PAYMENT_MODE: "YOOKASSA", YOOKASSA_SHOP_ID: "123456", YOOKASSA_SECRET_KEY: "test_" + "y".repeat(64) }).some((error) => error.includes("live_")));
  assert.ok(getErrors({ PAYMENT_MODE: "OTHER" }).some((error) => error.includes("PAYMENT_MODE")));
  assert.ok(getErrors({ VK_OAUTH_REDIRECT: "https://evil.example/callback" }).some((error) => error.includes("VK_OAUTH_REDIRECT")));
  assert.ok(getErrors({ NEXT_PUBLIC_DEMO_MODE: "1" }).some((error) => error.includes("NEXT_PUBLIC_DEMO_MODE")));
  assert.ok(getErrors({ NEXT_PUBLIC_DEMO_SEED: "true" }).some((error) => error.includes("NEXT_PUBLIC_DEMO_SEED")));
  assert.ok(getErrors({ PAYMENT_MODE: "YOOKASSA", YOOKASSA_SECRET_KEY: "CHANGE_ME" }).some((error) => error.includes("YOOKASSA_SECRET_KEY")));
  assert.ok(getErrors({ SMTP_TLS_REJECT_UNAUTHORIZED: "false" }).some((error) => error.includes("SMTP_TLS_REJECT_UNAUTHORIZED")));
  assert.ok(getErrors({ N8N_WEBHOOK_URL: "https://n8n.conditera.ru" }).some((error) => error.includes("N8N_WEBHOOK_URL")));
  assert.ok(getErrors({ N8N_ADMIN_EMAIL: "not-an-email" }).some((error) => error.includes("N8N_ADMIN_EMAIL")));
  assert.ok(getErrors({ N8N_ADMIN_PASSWORD: "lowercase-password-2026" }).some((error) => error.includes("N8N_ADMIN_PASSWORD")));
  assert.ok(getErrors({ VAPID_PUBLIC_KEY: "CHANGE_ME" }).some((error) => error.includes("VAPID_PUBLIC_KEY")));
  const runtimeWithoutBackup = { ...runtime };
  delete runtimeWithoutBackup.BACKUP_DATABASE_PASSWORD;
  assert.ok(getErrors({}, runtimeWithoutBackup).some((error) => error.includes("BACKUP_DATABASE_PASSWORD")));
  assert.ok(getErrors({ BACKUP_RESTORE_PASSWORD: "" }).some((error) => error.includes("BACKUP_RESTORE_PASSWORD")));
  assert.ok(getErrors({ BACKUP_S3_BUCKET: "" }).some((error) => error.includes("BACKUP_S3_BUCKET")));
  assert.ok(getErrors({ BACKUP_S3_ENDPOINT: "http://s3.example.test" }).some((error) => error.includes("BACKUP_S3_ENDPOINT")));
  assert.ok(getErrors({ LLM_PROVIDER: "none" }).some((error) => error.includes("LLM_PROVIDER")));
  console.log("PASS: production environment preflight accepts complete config and blocks missing/unsafe OAuth, payment, SMTP, n8n, AI and backup settings.");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
