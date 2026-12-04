#!/usr/bin/env node
/**
 * Изолированные учётные записи для E2E-проверки профилей покупателя и кондитера.
 * Создаются только в отдельной CI-БД; не используют общие публичные demo-аккаунты,
 * поэтому защита входа с нового устройства не конфликтует с параллельными спеками.
 */
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("pg");
const bcrypt = require("bcryptjs");

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const runId = `${process.env.GITHUB_RUN_ID || "local"}-${process.env.E2E_PROJECT || "local"}`.replace(/[^a-zA-Z0-9-]/g, "-");
const password = "Demo123!";
const passwordHash = bcrypt.hashSync(password, 10);

function stableUuid(label) {
  const bytes = crypto.createHash("sha256").update(`conditera-e2e:${runId}:${label}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

const users = [
  { id: stableUuid("profile-customer"), email: `profile-customer-${runId}@e2e.conditera.test`, name: "E2E Покупатель", role: "CUSTOMER" },
  { id: stableUuid("profile-confectioner"), email: `profile-confectioner-${runId}@e2e.conditera.test`, name: "E2E Кондитер профиля", role: "CONFECTIONER", fixture: "profile" },
  { id: stableUuid("order-confectioner"), email: `order-confectioner-${runId}@e2e.conditera.test`, name: "E2E Кондитер заказа", role: "CONFECTIONER", fixture: "order" },
  { id: stableUuid("courier"), email: `courier-${runId}@e2e.conditera.test`, name: "E2E Курьер", role: "COURIER" },
];

const client = new Client({ connectionString: databaseUrl });
await client.connect();
try {
  for (const user of users) {
    await client.query("BEGIN");
    try {
      await client.query(
        `INSERT INTO auth.users (
           instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
           raw_app_meta_data, raw_user_meta_data,
           confirmation_token, recovery_token, email_change_token, email_change,
           email_change_token_new, email_change_token_current, phone_change,
           phone_change_token, reauthentication_token, action_token,
           is_sso_user, is_super_admin, created_at, updated_at
         )
         VALUES (
           '00000000-0000-0000-0000-000000000000'::uuid, $1, 'authenticated', 'authenticated',
           $2, '', now(), '{"provider":"email","providers":["email"]}'::jsonb, $3::jsonb,
           '', '', '', '', '', '', '', '', '', '', false, false, now(), now()
         )
         ON CONFLICT (id) DO UPDATE SET
           instance_id = EXCLUDED.instance_id,
           aud = EXCLUDED.aud,
           role = EXCLUDED.role,
           email = EXCLUDED.email,
           email_confirmed_at = COALESCE(auth.users.email_confirmed_at, now()),
           raw_app_meta_data = EXCLUDED.raw_app_meta_data,
           raw_user_meta_data = EXCLUDED.raw_user_meta_data,
           confirmation_token = '',
           recovery_token = '',
           email_change_token = '',
           email_change = '',
           email_change_token_new = '',
           email_change_token_current = '',
           phone_change = '',
           phone_change_token = '',
           reauthentication_token = '',
           action_token = '',
           is_sso_user = false,
           is_super_admin = false,
           updated_at = now()`,
        [user.id, user.email, JSON.stringify({ name: user.name, e2e: true })],
      );
      await client.query(
        `INSERT INTO public.profiles (id, email, name, is_verified, password_hash, is_blocked, loyalty_level, bonus_balance)
         VALUES ($1, $2, $3, true, $4, false, 'BRONZE', 0)
         ON CONFLICT (id) DO UPDATE SET
           email = EXCLUDED.email, name = EXCLUDED.name, is_verified = true,
           password_hash = EXCLUDED.password_hash, is_blocked = false`,
        [user.id, user.email, user.name, passwordHash],
      );
      await client.query(
        `INSERT INTO public.user_roles (user_id, role, is_active)
         VALUES ($1, $2::user_role, true)
         ON CONFLICT (user_id, role) DO UPDATE SET is_active = true, deactivated_at = NULL`,
        [user.id, user.role],
      );
      if (user.role === "CONFECTIONER") {
        const confectionerId = `conf_e2e_${runId}_${user.fixture}`;
        const slug = `e2e-${user.fixture}-${runId}`;
        await client.query(
          `INSERT INTO public.confectioners
             (id, "userId", "businessName", slug, description, avatar, cover, city, location,
              rating, "reviewsCount", "ordersCount", verified, "verificationStatus",
              "trustLevel", tariff, "legalInfo", "taxMode", specialization, "portfolioImages",
              "followersCount", "responseTime", "joinedAt", "selfPickup", "deliveryOptions",
              "paymentSettings", "ecoBadges", balance, "totalEarnings", "monthlyEarnings",
              "createdAt", "updatedAt")
           VALUES
             ($1, $2, $3, $4, 'Изолированный кондитер для браузерного E2E.',
              'https://i.pravatar.cc/150?img=12', NULL, 'Москва', '{}'::jsonb,
              5, 0, 0, true, 'approved', 'VERIFIED', 'BASIC', '{}'::jsonb, 'NPD',
              ARRAY['Торты']::TEXT[], ARRAY[]::TEXT[], 0, 'быстро', now(), true,
              ARRAY['own']::TEXT[], '{}'::jsonb, ARRAY[]::TEXT[], 0, 0, 0, now(), now())
           ON CONFLICT (id) DO UPDATE SET
             "userId" = EXCLUDED."userId",
             "businessName" = EXCLUDED."businessName",
             slug = EXCLUDED.slug,
             verified = true,
             "verificationStatus" = 'approved',
             "updatedAt" = now()`,
          [confectionerId, user.id, user.name, slug],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
  console.log(`E2E profile accounts ready: ${users.map((u) => u.email).join(", ")}`);
  console.log(`PROFILE_E2E_CUSTOMER_EMAIL=${users[0].email}`);
  console.log(`PROFILE_E2E_CONFECTIONER_EMAIL=${users[1].email}`);
  console.log(`E2E_ORDER_CONFECTIONER_EMAIL=${users[2].email}`);
  console.log(`E2E_COURIER_EMAIL=${users[3].email}`);
} finally {
  await client.end();
}
