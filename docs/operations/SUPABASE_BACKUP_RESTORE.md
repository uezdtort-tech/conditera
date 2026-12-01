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

- `database.sql.gz.age` — age-зашифрованный логический PG17 dump базы `conditera`;
- `storage-objects.tar.gz.age` — age-зашифрованный архив фактического Docker volume Supabase Storage;
- `storage-files.sha256.age` — age-зашифрованный список SHA-256 каждого файла Storage volume, сформированный при создании копии;
- `manifest.txt.age` — age-зашифрованный manifest с версиями PostgreSQL/pg_dump, числом таблиц, размерами и SHA-256 всех артефактов.

Скрипт проверяет gzip/tar, формирует комплект атомарно и отправляет все три файла в отдельный S3-compatible bucket. Перед сообщением об успехе он проверяет удалённый manifest и наличие каждого артефакта в bucket.

**Production не принимает local-only backup за резервную копию.** Без `BACKUP_S3_BUCKET` операция завершается ошибкой. `BACKUP_ALLOW_LOCAL_ONLY=true` разрешён только для явной локальной разработки.

В комплект не входят cluster globals, роли, пароли ролей и ACL/grants. В целевом PG17 должны быть заранее подготовлены Supabase extensions и bootstrap-роли. Внешние OAuth/SMTP/YooKassa/DNS/TLS секреты этим комплектом не сохраняются.

## Создание off-host копии

Host process должен получить секреты из защищённого environment/secret manager. Не выполняйте `source .env.production`: dotenv-файл не является shell-скриптом.

Сгенерируйте age identity на отдельном restore host и не переносите private key на production backup host:

```bash
age-keygen -o /secure/restore-only/conditera-backup.agekey
age-keygen -y /secure/restore-only/conditera-backup.agekey
```

В production environment передаётся только публичный recipient из второй команды. На restore host задаётся путь к private identity через `BACKUP_AGE_IDENTITY_FILE`. Не добавляйте private identity или её содержимое в production `.env`, репозиторий или S3.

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

Скрипт получает `POSTGRES_PASSWORD` изнутри работающего DB-контейнера, подключается к PostgreSQL по TCP loopback внутри контейнера, а Storage volume определяет по mount point `/opt/supabase/services/storage/var/lib/storage`. Исходные контейнеры, БД и volumes не останавливаются и не изменяются. Source PG17 `55432` и отдельный restore PG17 `55433` привязаны только к `127.0.0.1`; публичного PostgreSQL-порта нет. Внутри web-контейнера приложение подключается к `supabase-runtime:5432`, а не к loopback.

## Проверка восстановления на отдельном PG17

Для отдельного restore-хоста используйте только автономный Compose-файл, без запуска production Supabase Runtime:

```bash
export BACKUP_RESTORE_PASSWORD='REPLACE_WITH_A_LONG_RANDOM_PASSWORD'
export BACKUP_RESTORE_PORT=55433
docker compose -f docker-compose.backup-restore-pg17.yml up -d
```

Source PostgreSQL production публикуется только на loopback порту `55431`. С restore-хоста поднимите SSH-туннель к production-хосту:

```bash
ssh -N -L 55431:127.0.0.1:55433 <production-user>@<production-host>
```

На restore-хосте задайте `BACKUP_DATABASE_URL` через этот туннель, `BACKUP_RESTORE_DATABASE_URL` на локальный restore-кластер `127.0.0.1:55432`, S3 read credentials и `BACKUP_AGE_IDENTITY_FILE` с приватной age identity. Приватный ключ остаётся только на restore-хосте.

Затем выполните проверку полного комплекта из S3:

```bash
./scripts/ops/verify-supabase-runtime-backup.sh \
  "s3://<bucket>/<prefix>" \
  "<conditera-supabase-UTC-timestamp>"
```


Для restore host требуются `age`, PostgreSQL 17 client (`psql`) и приватный identity-файл, соответствующий `BACKUP_AGE_RECIPIENT`. Приватный ключ хранить отдельно от production host, репозитория и S3 bucket; задавать только через `BACKUP_AGE_IDENTITY_FILE`.

Требуются:
- `BACKUP_DATABASE_URL` — host-side подключение к исходной БД `conditera` через `127.0.0.1:55432`; Compose публикует source PG17 только на loopback. В web-контейнере `BACKUP_DATABASE_URL` отдельно переопределяется на внутренний адрес `supabase-runtime:5432`.
- `BACKUP_RESTORE_DATABASE_URL` — административное подключение к отдельному PostgreSQL 17 restore-кластеру, не к production-кластеру; стандартный локальный target — `127.0.0.1:55433` (контейнер `backup-restore`), порт привязан только к loopback.
- S3 credentials или локальная директория с ранее скачанным backup bundle.

Запуск:

```bash
bash scripts/ops/verify-supabase-runtime-backup.sh \
  /var/backups/conditera/supabase \
  conditera-supabase-YYYYMMDDTHHMMSSZ
```

Проверка:
1. скачивает encrypted bundle (или использует локальный encrypted bundle), расшифровывает его приватным age identity и сверяет SHA-256 manifest и целостность gzip/tar;
2. восстанавливает SQL dump во временную БД с префиксом `conditera_restore_verify_` на отдельном PG17;
3. сравнивает набор пользовательских таблиц и точные количества строк с источником;
4. распаковывает Storage архив во временный каталог restore host;
5. сравнивает SHA-256 каждого восстановленного файла с зашифрованным per-file manifest, созданным при backup. Restore host не требует доступа к Docker daemon или исходному Storage volume production-хоста;
6. удаляет только временную БД с защищённым префиксом и созданный временный volume.

Целевой restore-кластер должен содержать совместимые Supabase extensions и роли. Нельзя указывать production source в качестве restore target. Скрипт отказывается работать, если source и restore URL указывают на один PostgreSQL host.

## Production release gate

Production backup/restore не считается готовым, пока владелец не предоставил реальные S3 credentials, age recipient/private restore identity и отдельный PG17 shadow endpoint и не выполнен успешный restore rehearsal.

До переключения production traffic необходимо сверить Auth users, profiles, роли, миграционный ledger, заказы, payments/refunds, RLS, функции и реальные Storage objects, а также пройти регистрацию, OAuth, checkout, webhook, возвраты, загрузку/скачивание медиа и Realtime.

Старые volumes нельзя удалять до завершения периода наблюдения. Нельзя подключать PG15 data directory к PG17. Запрещены `docker compose down -v`, `docker volume rm` и `docker system prune --volumes` во время миграции и восстановления.

## Фактическое ограничение

Скрипты и release gates добавлены в репозиторий. Это ещё не доказательство существования внешней копии: без настоящего S3 endpoint/credentials и отдельного PG17 restore target backup/restore остаётся незавершённым.
