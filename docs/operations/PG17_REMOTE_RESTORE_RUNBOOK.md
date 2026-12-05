# PG17 Remote Backup Restore Runbook

## Purpose

This runbook verifies a production Supabase Runtime backup on a separate PostgreSQL 17 restore host. The restore host holds the age private identity. The production host holds only the public age recipient and uploads encrypted artifacts to off-host S3-compatible storage.

## Encrypted bundle

Each backup directory contains five encrypted artifacts:

- `database.sql.gz.age` — PostgreSQL 17 logical database dump;
- `cluster-globals.sql.gz.age` — PostgreSQL roles, role memberships and cluster-level globals;
- `storage-objects.tar.gz.age` — Supabase Storage volume archive;
- `storage-files.sha256.age` — per-file SHA-256 manifest captured from the source Storage volume while it was mounted read-only;
- `manifest.txt.age` — encrypted versions, sizes, file count and artifact checksums.

The database dump is created with `--no-owner --no-privileges`; per-object ACLs are therefore not part of this artifact. Cluster roles and memberships are included separately. The verifier decrypts into a temporary directory, validates the database dump, cluster-globals gzip/checksum, Storage archive and per-file manifest, restores the database into a separate PG17 cluster, compares source and restored schema/row counts, and compares every extracted Storage file against the encrypted per-file manifest. It does not blindly replay cluster globals over existing Supabase system roles; role conflicts must be reviewed using the procedure below.

The verifier does not require access to the production Docker daemon or the production Storage volume.

## Production host configuration

- Source PostgreSQL 17 is published only on `127.0.0.1:55432`.
- The backup script runs `pg_dump` and `pg_dumpall --globals-only` inside the selected source DB container using its database administrator credentials.
- Configure `BACKUP_S3_BUCKET`, `BACKUP_S3_PREFIX`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_REGION`, `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY`.
- Configure the public `BACKUP_AGE_RECIPIENT`; do not place the private identity on the production host.
- Keep `BACKUP_ALLOW_LOCAL_ONLY=false`; a local-only backup is not a successful production backup.
- `SUPABASE_BACKUP_DIR` is the local encrypted staging/retention directory.

The canonical backup command is:

```bash
bash scripts/ops/backup-supabase-runtime-offsite.sh
```

A successful run requires upload of all five encrypted artifacts to the configured off-host S3 bucket and remote object verification. A local encrypted directory alone is not production backup evidence.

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

`BACKUP_DATABASE_URL` is a read-only source connection used by the verifier for schema/row-count comparison; it is not the privileged credential used by the production backup container. The restore database is local to the restore host. Use read-only S3 credentials for the restore rehearsal. The age private identity must remain on the restore host and must never be committed, uploaded to S3, or added to the production `.env`.

Run the full restore rehearsal against the off-host bundle:

```bash
bash scripts/ops/verify-supabase-runtime-backup-remote.sh \
  "s3://<bucket>/conditera/supabase" \
  "<conditera-supabase-UTC-timestamp>"
```

Required success evidence:

- all five encrypted artifacts are downloaded and present;
- the database dump and cluster-globals dump decrypt and pass gzip/checksum verification;
- PostgreSQL 17 restores successfully into the separate restore cluster;
- schema and row-count comparisons pass;
- Storage archive is extracted into a disposable Docker volume on the restore host;
- every restored Storage file matches the encrypted source per-file SHA-256 manifest;
- the temporary Storage restore volume is removed after verification;
- the verifier exits with `SUPABASE-RUNTIME-RESTORE-VERIFY: PASSED`.

## Cluster globals and role-conflict procedure

The verifier confirms the encrypted cluster-globals artifact and its checksum but does not execute it automatically. Before production cutover:

1. Decrypt `cluster-globals.sql.gz.age` only on the restore host.
2. Compare the source roles with roles already provisioned by the Supabase PG17 image.
3. Do not blindly replay duplicate `CREATE ROLE` statements or overwrite built-in Supabase role passwords.
4. Apply only missing application roles, memberships and required role settings using the reviewed restore procedure.
5. Record which role/ACL statements were applied and verify application ownership/permissions on the restored database.

The release gate is not complete until the target roles are reconciled and the restored application can authenticate with its intended least-privilege roles.

## Release gate

A release is not backup-ready until an off-host encrypted bundle exists, a restore rehearsal has passed on a separate PG17 cluster, and required application roles have been reconciled. Do not mark the backup gate complete based only on a successful `pg_dump`, local archive, Docker healthcheck, or CI mock.
