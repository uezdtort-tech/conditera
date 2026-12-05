#!/usr/bin/env node
/**
 * Изолированные GoTrue-учётные записи для браузерных E2E.
 *
 * Принципиально не вставляем строки напрямую в auth.users: только GoTrue
 * создаёт пользователя и формирует корректные password/token/session поля.
 * SQL используется исключительно для прикладных profiles, user_roles и
 * confectioners. Это зеркалирует production-путь регистрации и входа.
 */
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("pg");

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const authUrl = (process.env.SUPABASE_AUTH_URL || "http://127.0.0.1:9999").replace(/\/$/, "");
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) throw new Error("JWT_SECRET is required");
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || createServiceRoleJwt(jwtSecret);
const runId = `${process.env.GITHUB_RUN_ID || "local"}-${process.env.E2E_PROJECT || "local"}`.replace(/[^a-zA-Z0-9-]/g, "-");
const password = "Demo123!";

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

function createServiceRoleJwt(secret) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  // Match setup.mjs:createDemoServiceRoleToken, which GoTrue Admin API
  // uses for the same isolated CI database and JWT secret.
  const payload = base64url(JSON.stringify({
    iss: "supabase",
    aud: "authenticated",
    role: "service_role",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${payload}`;
  const signature = crypto.createHmac("sha256", secret).update(unsigned).digest("base64url");
  return `${unsigned}.${signature}`;
}

async function createGoTrueUser(user) {
  const response = await fetch(`${authUrl}/admin/users`, {
    method: "POST",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      email: user.email,
      password,
      email_confirm: true,
      user_metadata: { name: user.name, e2e: true },
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.id !== "string") {
    throw new Error(`GoTrue admin create user failed (${response.status}) for ${user.email}: ${body.msg || body.message || body.error_description || body.error || "user id missing"}`);
  }
  return body.id;
}

const users = [
  { email: `profile-customer-${runId}@e2e.conditera.test`, name: "E2E Покупатель", role: "CUSTOMER" },
  { email: `profile-confectioner-${runId}@e2e.conditera.test`, name: "E2E Кондитер профиля", role: "CONFECTIONER", fixture: "profile" },
  { email: `order-confectioner-${runId}@e2e.conditera.test`, name: "E2E Кондитер заказа", role: "CONFECTIONER", fixture: "order" },
  { email: `courier-${runId}@e2e.conditera.test`, name: "E2E Курьер", role: "COURIER" },
  { email: `checkout-customer-${runId}@e2e.conditera.test`, name: "E2E Покупатель checkout", role: "CUSTOMER" },
  { email: `inquiry-customer-${runId}@e2e.conditera.test`, name: "E2E Покупатель проекта", role: "CUSTOMER", fixture: "inquiry" },
  { email: `inquiry-confectioner-${runId}@e2e.conditera.test`, name: "E2E Кондитер проекта", role: "CONFECTIONER", fixture: "inquiry" },
  { email: `api-customer-${runId}@e2e.conditera.test`, name: "E2E Покупатель API", role: "CUSTOMER" },
];

const client = new Client({ connectionString: databaseUrl });
await client.connect();
const createdUserIds = [];
try {
  for (const user of users) {
    const userId = await createGoTrueUser(user);
    createdUserIds.push(userId);
    await client.query("BEGIN");
    try {
      await client.query(
        `INSERT INTO public.profiles
           (id, email, name, is_verified, password_hash, is_blocked, loyalty_level, bonus_balance)
         VALUES ($1, $2, $3, true, NULL, false, 'BRONZE', 0)
         ON CONFLICT (id) DO UPDATE SET
           email = EXCLUDED.email,
           name = EXCLUDED.name,
           is_verified = true,
           password_hash = NULL,
           is_blocked = false`,
        [userId, user.email, user.name],
      );
      await client.query(
        `INSERT INTO public.user_roles (user_id, role, is_active)
         VALUES ($1, $2::user_role, true)
         ON CONFLICT (user_id, role) DO UPDATE SET is_active = true, deactivated_at = NULL`,
        [userId, user.role],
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
          [confectionerId, userId, user.name, slug],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  console.log(`E2E GoTrue profile accounts ready: ${users.map((u) => u.email).join(", ")}`);
  console.log(`PROFILE_E2E_CUSTOMER_EMAIL=${users[0].email}`);
  console.log(`PROFILE_E2E_CONFECTIONER_EMAIL=${users[1].email}`);
  console.log(`E2E_ORDER_CONFECTIONER_EMAIL=${users[2].email}`);
  console.log(`E2E_COURIER_EMAIL=${users[3].email}`);
  console.log(`E2E_CHECKOUT_CUSTOMER_EMAIL=${users[4].email}`);
  console.log(`E2E_INQUIRY_CUSTOMER_EMAIL=${users[5].email}`);
  console.log(`E2E_INQUIRY_CONFECTIONER_EMAIL=${users[6].email}`);
  // /api/inquiries принимает user_roles.user_id (UUID), а не внутренний
  // строковый PK public.confectioners.id. Выдаём именно GoTrue user UUID.
  console.log(`E2E_INQUIRY_CONFECTIONER_ID=${createdUserIds[6]}`);
  console.log(`E2E_API_CUSTOMER_EMAIL=${users[7].email}`);
} catch (error) {
  // При частичном seed не оставляем сиротские auth-пользователи в одноразовой БД.
  for (const userId of createdUserIds.reverse()) {
    await fetch(`${authUrl}/admin/users/${userId}`, {
      method: "DELETE",
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
    }).catch(() => undefined);
  }
  throw error;
} finally {
  await client.end();
}