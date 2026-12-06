# Резервное копирование и проверка восстановления Supabase PostgreSQL 17

## Каноническая конфигурация текущего Compose

- Runtime container: `conditera-supabase-runtime` (PostgreSQL + Supabase services in one container).
- Storage volume: `supabase_runtime_storage_data` inside the runtime container.
- Рабочая БД: `conditera`.
- Административная роль: `supabase_admin`.
- PostgreSQL: 17.x.
- Storage volume определяется по mount point `/opt/supabase/services/storage/var/lib/storage`; имя volume не нужно угадывать.

Этот документ относится к `docker-compose.supabase-single-container.yml` + `Dockerfile.supabase-runtime-poc`; legacy multi-container Supabase services должны оставаться выключенными.

## Состав резервной копии

`scripts/ops/backup-supabase-runtime.sh` создаёт полный комплект из:

- `database.sql.gz.age` — age-зашифрованный логический dump базы `conditera`, снятый `pg_dump` из исходного контейнера (PG15/16/17) и предназначенный для восстановления в PG17;
- `cluster-globals.sql.gz.age` — age-зашифрованный `pg_dumpall --globals-only` с ролями и cluster-level grants;
- `storage-objects.tar.gz.age` — age-зашифрованный архив фактического Docker volume Supabase Storage;
- `storage-files.sha256.age` — age-зашифрованный SHA-256 manifest каждого Storage-объекта;
- `manifest.txt.age` — age-зашифрованный manifest версий PostgreSQL/pg_dump, размеров, количества файлов и SHA-256 всех расшифрованных артефактов и дополнительных зашифрованных manifest-файлов.

Скрипт проверяет gzip/tar и формирование per-file manifest, шифрует каждый артефакт до сохранения, формирует комплект атомарно и отправляет его в отдельный S3-compatible bucket. Перед сообщением об успехе он сверяет удалённый manifest и наличие всех пяти зашифрованных артефактов в bucket.

**Production не принимает local-only backup за резервную копию.** Без `BACKUP_S3_BUCKET` операция завершается ошибкой. `BACKUP_ALLOW_LOCAL_ONLY=true` разрешён только для явной локальной разработки.

В комплект входят cluster globals, роли и grants. При восстановлении их нужно применять по отдельной процедуре с учётом уже существующих системных Supabase-ролей; автоматическое разрешение конфликтов ролей не выполняется. Внешние OAuth/SMTP/YooKassa/DNS/TLS секреты этим комплектом не сохраняются.

## Создание off-host копии

Host process должен получить секреты из защищённого environment/secret manager. Не выполняйте `source .env.production`: dotenv-файл не является shell-скриптом.

Сгенерируйте age identity на отдельном restore host и не переносите private key на production backup host:

```bash
age-keygen -o /secure/restore-only/conditera-backup.agekey
age-keygen -y /secure/restore-only/conditera-backup.agekey
```

В production environment передаётся только публичный recipient из второй команды. На restore host задаётся путь к private identity через `BACKUP_AGE_IDENTITY_FILE`.

Обязательные переменные:
- `BACKUP_S3_ENDPOINT` — HTTPS endpoint;
- `BACKUP_S3_BUCKET`;
- `BACKUP_S3_REGION`;
- `BACKUP_S3_ACCESS_KEY_ID`;
- `BACKUP_S3_SECRET_ACCESS_KEY`;
- `BACKUP_S3_PREFIX`;
- `BACKUP_AGE_RECIPIENT` — публичный age recipient; private identity не хранится на production backup host;
- `SUPABASE_BACKUP_DIR` (необязательно, по умолчанию `/var/backups/conditera/supabase`).

Запуск на Docker-хосте:

```bash
bash scripts/ops/backup-supabase-runtime.sh
```

Скрипт получает `POSTGRES_PASSWORD` изнутри работающего DB-контейнера, подключается к PostgreSQL по TCP loopback внутри контейнера, а Storage volume определяет по mount point `/opt/supabase/services/storage/var/lib/storage`. Исходные контейнеры, БД и volumes не останавливаются и не изменяются. Порт `55432` привязан только к `127.0.0.1`, публичного PostgreSQL-порта нет. Внутри web-контейнера приложение подключается к `supabase-runtime:5432`, а не к loopback.

## Проверка восстановления на отдельном PG17

Для restore host требуются `age`, PostgreSQL 17 client (`psql`) для целевого restore и приватный identity-файл, соответствующий `BACKUP_AGE_RECIPIENT`. Приватный ключ хранить отдельно от production host, репозитория и S3 bucket; задавать только через `BACKUP_AGE_IDENTITY_FILE`.

Требуются:
- `DIRECT_DATABASE_URL` — host-side подключение к исходной БД `conditera` (PG15/16/17) через её loopback endpoint;
- `BACKUP_RESTORE_DATABASE_URL` — административное подключение к отдельному PostgreSQL 17 shadow-кластеру, не к production-кластеру;
- S3 credentials или локальная директория с ранее скачанным backup bundle.

Запуск:

```bash
bash scripts/ops/verify-supabase-runtime-backup.sh \
  /var/backups/conditera/supabase \
  conditera-supabase-YYYYMMDDTHHMMSSZ
```

Проверка:
1. скачивает encrypted bundle (или использует локальный encrypted bundle), расшифровывает его приватным age identity и сверяет SHA-256 базы, cluster globals, Storage archive, per-file manifest и целостность gzip/tar;
2. восстанавливает SQL dump во временную БД с префиксом `conditera_restore_verify_` на отдельном PG17;
3. сравнивает набор пользовательских таблиц и точные количества строк с источником;
4. распаковывает Storage архив во временный Docker volume;
5. сравнивает SHA-256 каждого Storage-файла с исходным volume;
6. проверяет целостность зашифрованного cluster-globals dump. Применение ролей выполняется отдельно по процедуре разрешения конфликтов;
7. удаляет только временную БД с защищённым префиксом и созданный временный volume.

Для отдельного restore host без доступа к исходному Storage volume используется `scripts/ops/verify-supabase-runtime-backup-remote.sh`: он извлекает Storage в изолированный volume и сверяет каждый объект с зашифрованным per-file manifest.

Исходный логический dump поддерживается для PG15/16/17; `pg_dump` запускается внутри исходного DB container, поэтому его версия соответствует источнику. Целевой restore-кластер всегда должен быть PostgreSQL 17 и содержать совместимые Supabase extensions и роли. Источники новее PG17 требуют отдельного плана совместимости/понижения и не должны обходить version gate. Нельзя указывать production source в качестве restore target. Скрипт отказывается работать, если source и restore URL указывают на один PostgreSQL host.

## Production release gate

Production backup/restore не считается готовым, пока владелец не предоставил реальные S3 credentials, age recipient/private restore identity и отдельный PG17 shadow endpoint и не выполнен успешный restore rehearsal.

До переключения production traffic необходимо сверить Auth users, profiles, роли, миграционный ledger, заказы, payments/refunds, RLS, функции и реальные Storage objects, а также пройти регистрацию, OAuth, checkout, webhook, возвраты, загрузку/скачивание медиа и Realtime.

Старые volumes нельзя удалять до завершения периода наблюдения. Нельзя подключать PG15 data directory к PG17. Запрещены `docker compose down -v`, `docker volume rm` и `docker system prune --volumes` во время миграции и восстановления.

## Фактическое ограничение

Скрипты и release gates добавлены в репозиторий. Это ещё не доказательство существования внешней копии: без настоящего S3 endpoint/credentials и отдельного PG17 restore target backup/restore остаётся незавершённым.
