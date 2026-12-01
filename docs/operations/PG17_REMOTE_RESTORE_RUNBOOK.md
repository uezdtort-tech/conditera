# PG17 Remote Backup Restore Runbook

## Purpose

This runbook verifies a production Supabase Runtime backup on a separate PostgreSQL 17 restore host. The restore host holds the age private identity. The production host holds only the public age recipient and uploads encrypted artifacts to off-host S3-compatible storage.

## Encrypted bundle

Each backup directory contains four encrypted artifacts:

- `database.sql.gz.age` — PostgreSQL 17 logical dump;
- `storage-objects.tar.gz.age` — Supabase Storage volume archive;
- `storage-files.sha256.age` — per-file SHA-256 manifest captured from the source Storage volume while it was mounted read-only;
- `manifest.txt.age` — encrypted versions, sizes, file count and artifact checksums.

The restore verifier decrypts into a temporary directory, validates the PostgreSQL dump and Storage archive, restores the database into a separate PG17 cluster, compares source and restored schema/row counts, and compares every extracted Storage file against the encrypted per-file manifest. The verifier does not require access to the production Docker daemon or the production Storage volume.

## Production host configuration

- Source PostgreSQL 17 is published only on `127.0.0.1:55432`.
- `BACKUP_DATABASE_URL` is the host-side read-only connection for the `conditera_backup` role on port `55432`.
- Configure `BACKUP_S3_BUCKET`, `BACKUP_S3_PREFIX`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_REGION`, `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY`.
- Configure the public `BACKUP_AGE_RECIPIENT`; do not place the private identity on the production host.
- Keep `BACKUP_ALLOW_LOCAL_ONLY=false`; a local-only backup is not a successful production backup.
- `SUPABASE_BACKUP_DIR` is the local encrypted staging/retention directory.

The canonical backup command is:

```bash
bash scripts/ops/backup-supabase-runtime-offsite.sh
```

A successful run requires upload to the configured off-host S3 bucket and remote object verification. A local encrypted directory alone is not production backup evidence.

## Separate restore host

Start only the standalone restore database on the restore host:

```bash
export BACKUP_RESTORE_PASSWORD='REPLACE_WITH_A_LONG_RANDOM_PASSWORD'
export BACKUP_RESTORE_PORT=55433
docker compose -f docker-compose.backup-restore-pg17.yml up -d
```

The service uses `supabase/postgres:17.12.0.005`, stores data in its own volume and binds port `55433` to loopback only. The restore host also needs a working Docker daemon: the verifier restores the Storage archive into a disposable Docker volume, verifies every file hash there, and removes that volume on exit.

Open an SSH tunnel from the restore host to the production host:

```bash
ssh -N -L 55432:127.0.0.1:55432 <production-user>@<production-host>
```

On the restore host, export:

```bash
export BACKUP_DATABASE_URL='postgresql://conditera_backup:<SOURCE_BACKUP_PASSWORD>@127.0.0.1:55432/conditera'
export BACKUP_RESTORE_DATABASE_URL='postgresql://backup_restore_admin:<RESTORE_PASSWORD>@127.0.0.1:55433/postgres'
export BACKUP_AGE_IDENTITY_FILE='/secure/restore-only/conditera-backup.agekey'
export BACKUP_S3_BUCKET='<bucket>'
export BACKUP_S3_PREFIX='conditera/supabase'
export BACKUP_S3_ENDPOINT='https://<s3-compatible-endpoint>'
export BACKUP_S3_REGION='auto'
export BACKUP_S3_ACCESS_KEY_ID='<read-only-access-key>'
export BACKUP_S3_SECRET_ACCESS_KEY='<read-only-secret-key>'
```

The source database connection traverses the SSH tunnel. The restore database is local to the restore host. Use read-only S3 credentials for the restore rehearsal. The age private identity must remain on the restore host and must never be committed, uploaded to S3, or added to the production `.env`.

Run the full restore rehearsal against the off-host bundle:

```bash
bash scripts/ops/verify-supabase-runtime-backup-remote.sh \
  "s3://<bucket>/conditera/supabase" \
  "<conditera-supabase-UTC-timestamp>"
```

Required success evidence:

- the database dump decrypts and passes gzip/checksum verification;
- PostgreSQL 17 restores successfully into the separate restore cluster;
- schema and row-count comparisons pass;
- Storage archive is extracted into a disposable Docker volume on the restore host;
- every restored Storage file matches the encrypted source per-file SHA-256 manifest;
- the temporary Storage restore volume is removed after verification;
- the verifier exits with `SUPABASE-RUNTIME-RESTORE-VERIFY: PASSED`.

## Release gate

A release is not backup-ready until an off-host encrypted bundle exists and a restore rehearsal has passed on a separate PG17 cluster. Do not mark the backup gate complete based only on a successful `pg_dump`, local archive, Docker healthcheck, or CI mock.
