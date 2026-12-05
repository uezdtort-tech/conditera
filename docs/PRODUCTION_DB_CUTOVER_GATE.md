# Conditera — gate готовности единого PostgreSQL 17

## Целевой runtime

Цель — единый Supabase Runtime и один логический PostgreSQL database `conditera` на PostgreSQL 17. Целевая архитектура и успешная инициализация пустого кластера сами по себе не доказывают, что исходные production-базы пусты или что данные уже перенесены.

До cutover необходимо установить фактические production source endpoints и major versions, получить полный backup database + cluster globals/roles + Storage objects, сохранить bundle вне исходного host и выполнить restore rehearsal на отдельном PostgreSQL 17. Нельзя объявлять перенос ненужным без проверяемого evidence о составе и пустоте каждого фактического источника.

## Что должно быть подтверждено на точном SHA

Статусы CI/E2E/runtime в этом документе намеренно не объявляются PASS заранее. Для release gate нужны ссылки на завершённые workflow runs и логи на точном HEAD интеграционной ветки, включая:

- миграции на чистом PostgreSQL 17 и повторный запуск migration ledger;
- роли, grants, RLS и прикладные write paths;
- Auth signup/login/refresh/logout, подтверждение email, OAuth и 2FA;
- полный UI-сценарий покупателя и кондитера: каталог → checkout → подтверждение → производство → фото готовности → handoff → завершение;
- YooKassa webhook, идемпотентность, возвраты и финансовый ledger;
- Storage private bucket, upload/download/signed URL и проверку сохранности объектов;
- production build, Docker/Compose, Kong и единый Supabase Runtime smoke;
- Chromium и Mobile Chrome E2E.

Пока актуальные workflow runs на точном HEAD не получены и не завершены успешно, соответствующие пункты имеют статус UNVERIFIED, а не PASS.

## Канонический runtime

Каноническая конфигурация — единый Supabase Runtime на PostgreSQL 17. Не запускать параллельно устаревший split runtime и не подключать PG15/PG18 data directories к PG17.

Перед любым запуском использовать только актуальный launcher и env contract интеграционной ветки. Production secrets должны поступать из защищённого источника и проходить fail-closed preflight; значения из example-файлов не являются credentials.

## Обязательные owner/runtime gates

1. Подтвердить фактические production host, Compose project, container names, database URLs, PostgreSQL major versions и все используемые data volumes.
2. Создать полный зашифрованный backup обеих фактических БД, cluster globals/roles и Storage objects; проверить checksums и выгрузить bundle за пределы исходного host.
3. Выполнить restore на отдельном PostgreSQL 17 и сверить схемы, migration ledger, роли/grants, точные row counts, Auth users, profiles, orders, payments/refunds, inventory, recipes, RLS и Storage object hashes.
4. Восстановить проверенный bundle в целевой PG17 Runtime и повторить сверку уже на целевом volume.
5. Только затем проверить домен/TLS, GoTrue, OAuth, SMTP, YooKassa, checkout/refund, media upload/download, CMS и контрольный заказ.
6. Сохранить evidence и получить отдельное разрешение владельца на production cutover/deployment.

## Статус

До появления проверяемых результатов фактического backup, отдельного PG17 restore, восстановления в целевой PG17 и runtime/UI-приёмки статус остаётся BLOCKED. CI не заменяет проверку production host; наличие нового volume или успешный запуск пустого runtime не является переносом данных.