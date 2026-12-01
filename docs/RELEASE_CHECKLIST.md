# RELEASE CHECKLIST — чек-лист публикации Conditera

> Пункт считается выполненным только после фактического подтверждения на production/staging. Коммит в main не равен deployment.

## 1. Резервная копия и откат

- [ ] Заполнены реальные BACKUP_S3_* credentials, BACKUP_AGE_RECIPIENT и отдельный BACKUP_RESTORE_DATABASE_URL (PG17 shadow).
- [ ] На host установлен age и AWS CLI; private age identity находится только на restore host.
- [ ] Создан полный encrypted bundle: scripts/ops/backup-supabase-runtime.sh.
- [ ] Успешно выполнен restore rehearsal: scripts/ops/verify-supabase-runtime-backup.sh; сверены PG17 schema/rows и каждый Storage object.
- [ ] Предыдущий рабочий image SHA/tag и rollback procedure подтверждены.
- [ ] Не удалять старые volumes и не выполнять docker compose down -v до окончания окна наблюдения.

## 2. PostgreSQL 17 и миграции

- [ ] Production Compose запущен с тремя файлами: docker-compose.yml + docker-compose.supabase.yml + docker-compose.supabase-single-container.yml.
- [ ] Работает ровно один Supabase PG17 runtime и одна логическая БД conditera; legacy app DB/PgBouncer и legacy multi-container Supabase не активированы.
- [ ] Все файлы supabase/migrations применены в порядке; ledger совпадает с текущим набором миграций (последняя миграция в main: 0128).
- [ ] Проверены user_sessions, user_security_events, RLS session guard, fraud_log/ip_hash и роли Supabase.
- [ ] Восстановление на отдельный PG17 проверено без подключения restore target к production cluster.

## 3. Переменные окружения (значения НЕ коммитим и НЕ печатаем)

- [ ] DATABASE_URL → conditera_app на supabase-runtime:5432/conditera.
- [ ] DIRECT_DATABASE_URL → supabase_admin на 127.0.0.1:55432/conditera; публичного PostgreSQL-порта нет.
- [ ] POSTGRES_PASSWORD, APP_DATABASE_PASSWORD, JWT_SECRET (совпадает с GOTRUE_JWT_SECRET), TFA_ENCRYPTION_KEY, IP_HASH_SALT.
- [ ] NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_INTERNAL_URL.
- [ ] SUPABASE_SECRET_KEY_BASE, PG_META_CRYPTO_KEY, REALTIME_DB_ENC_KEY (16 chars), REALTIME_DB_ENC_KEY_GCM (32 chars).
- [ ] BACKUP_S3_ENDPOINT/Bucket/credentials, BACKUP_AGE_RECIPIENT, BACKUP_RESTORE_DATABASE_URL.
- [ ] SMTP, Yandex/VK/Google OAuth, YooKassa production credentials заданы перед включением соответствующих сценариев.
- [ ] JWT_REFRESH_SECRET не требуется: пользовательские токены выпускает только GoTrue.
- [ ] bash scripts/env-check.sh production проходит без placeholders и без вывода секретов.

## 4. Сборка, deployment и визуальная приёмка

- [ ] Docker build single-container Supabase runtime PG17 завершён успешно.
- [ ] Compose healthchecks зелёные; Caddy routes /api/auth/v1, /api/rest/v1, Storage и Realtime доступны.
- [ ] Browser acceptance пройден вручную: регистрация → подтверждение email → вход → TOTP/backup code → OAuth → заказ → YooKassa webhook → производство → передача.
- [ ] Проверены пользовательский и кондитерский интерфейсы реальным браузером и кликами, не только анализом исходников.
- [ ] CI/build и тестовые сценарии проверены отдельно. Автоматические тесты в текущей рабочей сессии не запускались.
- [ ] Production deployment и открытие трафика подтверждены отдельно; коммиты в main сами по себе не считаются deploy.

## 5. Тестовая оплата (тестовый контур YooKassa)

- [ ] Успешная оплата → заказ `payment_status=escrow`, запись `payments` создана.
- [ ] Повторная доставка webhook (повторный POST того же события) →
      ответ `idempotent:true`, бонусы/письма НЕ задублированы.
- [ ] Возврат (полный) → `refund.succeeded` → заказ `refunded`, сумма вернулась.
- [ ] Возврат частичный ×2 → сумма копится без дублей (RPC `apply_yookassa_refund`).

## 6. Вебхуки и уведомления

- [ ] Webhook URL зарегистрирован в YooKassa: `https://<домен>/api/payment/webhook`.
- [ ] Тестовое письмо (SMTP) доставляется; Telegram-уведомление приходит.
- [ ] Cron-эндпоинты отвечают 401 без `CRON_SECRET` и 200 с ним
      (пример: `/api/cron/escrow-release`).

## 7. Smoke-тесты (ручные, 10 минут)

- [ ] Главная → каталог → карточка товара → в корзину → checkout → заказ создан.
- [ ] Регистрация нового покупателя; логин; логин с 2FA (TOTP-код).
- [ ] Backup-код: одноразовость — второй логин тем же кодом → 401.
- [ ] Кабинет кондитера: товар создан/отредактирован; фото загружено.
- [ ] Админ: заявка на выплату видна; approve/reject с корректным 409 на повтор.
- [ ] `/robots.txt` и `/sitemap.xml` отвечают 200.

## 8. Мониторинг после релиза (первые 24–48 часов)

- [ ] `/api/health` на мониторинге (частота 1 мин, алерт на != 200).
- [ ] Логи web: нет `COMPENSATION FAILED`, `fail-closed`, `PGRST202`.
- [ ] Ошибки 5xx в access-логах < 0.5%.
- [ ] Ответственный за откат назначен и на связи (ФИО/контакт): __________

## 9. Подтверждение

- [ ] Все пункты выше выполнены.
- [ ] Подпись ответственного: __________  Дата: __________
