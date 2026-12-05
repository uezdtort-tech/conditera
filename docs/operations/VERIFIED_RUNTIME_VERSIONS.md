# Матрица версий Conditera

Срез реестров: **2026-12-05**. Это эксплуатационная матрица, а не разрешение на автоматический production rollout.
Основной runtime остаётся на **PostgreSQL 17**; обновление minor-релиза не меняет major и не требует смены volume.

## Закреплено в конфигурации

| Компонент | Целевая версия | Где закреплено / примечание |
|---|---:|---|
| Node.js | 26.14.0 LTS (Lithium) | `.nvmrc`, `package.json`, CI/E2E/PG17 workflow, Dockerfile |
| npm | 11.21.3 | npm, поставляемый с Node.js 26.14.0; не отдельный runtime |
| Supabase PostgreSQL | 17.12.0.006 | unified runtime Dockerfile, Compose и isolated restore verifier |
| n8n | 2.50.7 | последняя выбранная версия ветки 2.x; v2 оставлена осознанно до проверки миграции workflows на v3 |
| Meilisearch | 1.59.0 | основной Compose |
| Redis | 8.8.5-alpine | основной Compose, точный patch и Alpine-вариант |
| Caddy | 2.11.9 | основной Compose |
| PgBouncer | 1.25 | legacy Compose profile; точный тег доступен в используемом Docker Hub image |
| SimpleX SMP | 7.1.0 | официальный Docker Hub tag подтверждён; фиксируем именно версионированный образ |
| Mail server | Mailu 3.3 | текущий production mail stack; Mailpit не является заменой production SMTP |

## Опциональные инструменты / не развёрнуты в основном стеке

| Компонент | Версия-ориентир | Статус |
|---|---:|---|
| Ollama | 0.40.21 | версия для отдельного AI/model-runner профиля; сервиса Ollama в активном Compose нет |
| Mailpit | 1.34.1 | только локальная разработка; не подменять им Mailu в production |
| Supabase CLI | 3.5.0 | инструментальная версия для локальных операций; не является runtime-контейнером |

## Осознанные ограничения обновления

1. **n8n:** на 2026-12-02 стабильная ветка n8n 3 стала основной (3.4.1), а 2.x перешла в maintenance. Conditera пока фиксирует 2.50.7, поскольку автоматическое переключение major без проверки импорта, credentials, execution behavior и webhook маршрутов рискованно. Отдельная миграция на n8n 3 должна включать экспорт/резервную копию workflows и credentials, тестовый импорт и end-to-end проверку.
2. **SimpleX:** не переводить production на beta-релиз 7.1.0. Обновить после появления стабильного релиза и проверки SMP-совместимости клиентов.
3. **Ollama и Mailpit:** версии задокументированы для будущего dev/AI-профиля; сейчас сервисы не добавляются в production Compose автоматически.
4. **PostgreSQL:** запрещены переходы на PG15/PG18 и пересоздание существующих volumes ради обновления minor-релиза. Перед любым runtime rollout обязательны backup/read-back/restore acceptance на отдельном PostgreSQL 17.

## Источники версий

- Node.js 26.14.0 / npm 11.21.3: https://nodejs.org/en/download/archive/v26.14.0
- Supabase PostgreSQL tags: https://hub.docker.com/r/supabase/postgres/tags
- n8n releases: https://github.com/n8n-io/n8n/releases
- n8n v3 stable announcement: https://blog.n8n.io/n8n-v3-is-here/
- Meilisearch releases: https://github.com/meilisearch/meilisearch/releases
- Redis image tags: https://hub.docker.com/_/redis/tags
- PgBouncer Docker image tags: https://hub.docker.com/r/pgbouncer/pgbouncer/tags
- SimpleX SMP Docker image tags: https://hub.docker.com/r/simplexchat/smp-server/tags
- Caddy releases: https://github.com/caddyserver/caddy/releases
- PgBouncer releases: https://www.pgbouncer.org/downloads/
- SimpleX SMP releases: https://github.com/simplex-chat/simplexmq/releases
- Mailpit releases: https://github.com/axllent/mailpit/releases
- Ollama releases: https://github.com/ollama/ollama/releases
- Supabase CLI releases: https://github.com/supabase/cli/releases
