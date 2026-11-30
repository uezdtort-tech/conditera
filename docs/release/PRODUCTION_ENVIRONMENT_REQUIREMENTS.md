# Production environment requirements — Conditera

Актуальный контракт на 2026-11-30. Проверка секретов не выводит их значения. Значения из .env.production.example — placeholders; production readiness не подтверждается до их замены и live acceptance.

## 1. Каноническая инфраструктура

- Один PostgreSQL 17 runtime в контейнере conditera-supabase-runtime.
- Одна рабочая БД: conditera.
- Приложение подключается ролью conditera_app; Supabase internal roles обслуживают Auth/PostgREST/Storage/Realtime.
- PostgreSQL host-side доступ — только 127.0.0.1:55432, не публичный порт.
- Production Compose:
  docker compose -f docker-compose.yml -f docker-compose.supabase.yml -f docker-compose.supabase-single-container.yml up -d --build
- Overlay должен выключать legacy app DB/PgBouncer и legacy multi-container Supabase. Не запускать два PostgreSQL runtime параллельно.

**Ограничение:** single-container Dockerfile всё ещё помечен POC. Его build, запуск на production-хосте и визуальная проверка UI пока не подтверждены.

## 2. Обязательные production variables

| Переменная | Назначение |
|---|---|
| DATABASE_URL | conditera_app → supabase-runtime:5432/conditera внутри Compose |
| DIRECT_DATABASE_URL | supabase_admin → 127.0.0.1:55432/conditera для host backup/restore verifier |
| POSTGRES_PASSWORD | пароль PG17 runtime superuser |
| APP_DATABASE_PASSWORD | пароль ограниченной роли приложения conditera_app |
| JWT_SECRET | GoTrue HS256 signing secret; совпадает с GOTRUE_JWT_SECRET и PostgREST JWT secret |
| NEXT_PUBLIC_SUPABASE_URL, SUPABASE_INTERNAL_URL | внешний Kong URL и внутренний runtime URL |
| NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY | Supabase browser/service keys |
| SUPABASE_SECRET_KEY_BASE, PG_META_CRYPTO_KEY | секреты single-container runtime/pg-meta |
| REALTIME_DB_ENC_KEY, REALTIME_DB_ENC_KEY_GCM | Realtime encryption keys: ровно 16 и 32 символа |
| IP_HASH_SALT | обязательная соль anti-fraud IP hashing |
| TFA_ENCRYPTION_KEY | шифрование сохранённых TOTP secrets |
| CRON_SECRET | защищённые cron/admin maintenance endpoints |

JWT_REFRESH_SECRET больше не используется: приложение не выпускает собственные refresh JWT.

## 3. Off-host backup и restore prerequisites

Production preflight требует:
- BACKUP_S3_ENDPOINT (HTTPS), BACKUP_S3_BUCKET, BACKUP_S3_REGION, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY, BACKUP_S3_PREFIX;
- BACKUP_AGE_RECIPIENT — публичный age recipient; S3 получает только зашифрованные .age файлы;
- BACKUP_RESTORE_DATABASE_URL — отдельный PostgreSQL 17 shadow cluster, не production host;
- age и AWS CLI на backup host;
- приватный BACKUP_AGE_IDENTITY_FILE только на restore host. Private identity не хранить на production backup host, в репозитории или в S3.

Runtime backup/restore scripts:
- scripts/ops/backup-supabase-runtime.sh — PG17 database + Supabase Storage + manifest, client-side age encryption и S3 upload;
- scripts/ops/verify-supabase-runtime-backup.sh — decrypt, restore на отдельный PG17 и file-by-file Storage verification.

Наличие скриптов не означает, что внешняя копия уже существует. Пока реальные S3 credentials и shadow PG17 не подключены и restore rehearsal не выполнен, backup/restore release gate остаётся **не пройден**.

## 4. Интеграции первого релиза и дополнительные сервисы

| Переменная | Когда нужна |
|---|---|
| YANDEX_CLIENT_ID, YANDEX_CLIENT_SECRET (если confidential client) | **Обязателен:** Yandex ID OAuth |
| VK_CLIENT_ID, VK_CLIENT_SECRET (если требуется приложением VK ID) | **Обязателен:** VK ID OAuth |
| GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET | **Обязателен:** Google OAuth |
| YOOKASSA_SHOP_ID, YOOKASSA_SECRET_KEY с префиксом live_ | **Обязателен:** paid checkout/webhooks/refunds |
| SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM | **Обязателен:** email confirmation, magic links, password recovery |
| N8N_WEBHOOK_BASE_URL, N8N_WEBHOOK_SECRET | Дополнительно: automation |
| TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET | Дополнительно: Telegram bot/webhooks |
| VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY | Дополнительно: web push |

OAuth callback URLs:
- /api/auth/oauth/yandex/callback
- /api/auth/oauth/vk/callback
- /api/auth/oauth/google/callback

## 5. Production preflight and release gates

1. Заполнить .env.production по .env.production.example, передать secrets через защищённый secret manager.
2. Выполнить bash scripts/env-check.sh production; placeholders и невалидные URL/ключи должны блокировать запуск.
3. Собрать и поднять Compose overlay; подтвердить один runtime container и один PG17 cluster.
4. Выполнить миграции, проверить ledger, Auth, session registry/RLS и Storage.
5. Подключить реальные OAuth/SMTP/YooKassa credentials и пройти browser acceptance: registration → email confirmation → login/2FA → paid order → production → handover.
6. Подключить S3, создать зашифрованный off-host backup и выполнить restore rehearsal на отдельный PG17.
7. Только после всех gate — отдельное решение о production traffic/deployment.

Git-коммиты в main, статические проверки и наличие скриптов не равны deployment, backup или production acceptance.
