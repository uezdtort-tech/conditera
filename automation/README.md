# Автоматизация Conditera — n8n 2.x

## Production-доступ и безопасность

n8n работает как сервис единого Supabase Runtime Compose. Caddy проксирует UI/API по публичному HTTPS-маршруту `https://conditera.ru/n8n/`; это **не локальный-only сервис**. Порт 5678 не публикуется на host. Не документировать `127.0.0.1:5678` как рабочий способ доступа.

n8n 2.x использует owner account. Устаревшие `N8N_BASIC_AUTH_*` переменные не являются защитой UI. В single-runtime Compose должны быть переданы:

- `N8N_ADMIN_EMAIL` — адрес первичного owner account;
- `N8N_ADMIN_PASSWORD` — уникальный production-пароль;
- `N8N_ENCRYPTION_KEY` — постоянный ключ шифрования credentials;
- `APP_URL=http://web:3000` — внутренний адрес приложения для workflow HTTP nodes;
- `CRON_SECRET` — секрет для разрешённых cron endpoints.

`scripts/n8n-entrypoint.mjs` выполняет bootstrap owner account при первой инициализации volume. После создания owner account пароль хранится в самом n8n; изменение env-переменной не является процедурой ротации существующего owner password.

## Production allowlist workflows

JSON-файлы в `n8n-workflows/` — исходники. Наличие файла или поля `active: true` само по себе не доказывает импорт/активацию. В production entrypoint разрешён только проверенный workflow резервного копирования; остальные workflows остаются отключёнными, пока их API/auth/credentials не согласованы.

| Файл | Статус | Причина |
|---|---|---|
| `04-backup.json` | Разрешён production allowlist | Cron использует внутренний `APP_URL` и явный `X-Cron-Secret` header; credential mode не задаётся |
| `07-crm-integration.json` | Отключён | Нет подтверждённого внешнего CRM endpoint и production credential; не включать placeholder webhook |
| `09-delivery-management.json` | Отключён | Courier API требует действующую GoTrue-сессию с ролью `COURIER`; статический `N8N_SERVICE_TOKEN`/`N8N_COURIER_TOKEN` не является такой сессией. Не включать workflow до реализации безопасного service-to-service grant/refresh contract |
| Остальные workflow JSON | Черновики | Требуют отдельной проверки endpoint, прав, идемпотентности и production secrets |

## Конвенции

- Все cron HTTP nodes используют только `APP_URL=http://web:3000`, не пользовательский URL и не публичный домен.
- Мутации cron требуют `X-Cron-Secret`; проверка выполняется в `src/lib/cron-auth.ts`.
- Не добавлять n8n credentials, API tokens, webhook secrets или реальные данные пользователей в JSON и Git.
- Перед добавлением workflow обновить production allowlist и verifier, затем подтвердить импорт и фактическую активацию на runtime.
- История cron-прогонов записывается через `/api/cron/status` в отдельную append-only таблицу `public.cron_run_logs` (миграция `0154_durable_cron_run_logs.sql`) и отображается в админ-дашборде. Каждая запись — отдельная строка; параллельные запуски не перезаписывают общий JSON-массив. Доступ к таблице закрыт для `anon` и `authenticated`, запись и чтение выполняются серверной ролью. API возвращает последние 50 запусков.

## Доступ к UI

- Открывать только через `https://conditera.ru/n8n/`.
- Использовать owner credentials из защищённого хранилища; не использовать общие/дефолтные пароли.
- Поскольку route публично проксируется, владелец обязан поддерживать сильный пароль, MFA если доступно в установленной версии n8n, обновления n8n и мониторинг неуспешных входов.
- Не пытаться открыть `http://127.0.0.1:5678`: порт не опубликован на host.
