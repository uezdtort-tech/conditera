#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# CI-only logical backup smoke test. Production backups must use the encrypted
# scripts/ops/backup-supabase-runtime.sh workflow.
CONTAINER="\${SUPABASE_DB_CONTAINER:?SUPABASE_DB_CONTAINER is required}"
DB_NAME="\${SUPABASE_DB_NAME:-conditera}"
DB_USER="\${SUPABASE_DB_USER:-supabase_admin}"
BACKUP_DIR="\${SUPABASE_BACKUP_DIR:?SUPABASE_BACKUP_DIR is required}"
SQL_FILE="$BACKUP_DIR/database.sql.gz"
GLOBALS_FILE="$BACKUP_DIR/cluster-globals.sql.gz"
MANIFEST_FILE="$BACKUP_DIR/manifest.txt"

fail() {
  echo "PG17-CI-BACKUP FAILED: $*" >&2
  exit 1
}

command -v docker >/dev/null 2>&1 || fail "docker CLI is required"
command -v gzip >/dev/null 2>&1 || fail "gzip is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"
docker inspect "$CONTAINER" >/dev/null 2>&1 || fail "source PostgreSQL container not found"
[[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" == "true" ]] || fail "source PostgreSQL container is not running"

db_exec() {
  docker exec "$CONTAINER" sh -c \
    'export PGPASSWORD="\${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}"; exec "$@"' sh "$@"
}

SERVER_VERSION="$(db_exec psql -X -h 127.0.0.1 -p 5432 -U "$DB_USER" -d "$DB_NAME" -Atqc 'SHOW server_version')"
PG_DUMP_VERSION="$(db_exec pg_dump --version)"
PG_DUMP_MAJOR="$(printf '%s' "$PG_DUMP_VERSION" | awk '{print $NF}' | cut -d. -f1)"
[[ "\${SERVER_VERSION%%.*}" == "17" ]] || fail "expected PostgreSQL 17 server, found $SERVER_VERSION"
[[ "$PG_DUMP_MAJOR" == "17" ]] || fail "expected PostgreSQL 17 pg_dump, found $PG_DUMP_VERSION"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
rm -f "$SQL_FILE.tmp" "$GLOBALS_FILE.tmp" "$MANIFEST_FILE.tmp"

if ! db_exec pg_dump -h 127.0.0.1 -p 5432 -U "$DB_USER" -d "$DB_NAME" \
  --no-owner --no-privileges --format=plain | gzip -c > "$SQL_FILE.tmp"; then
  fail "PostgreSQL logical dump failed"
fi
if ! db_exec pg_dumpall -h 127.0.0.1 -p 5432 -U "$DB_USER" --globals-only \
  | gzip -c > "$GLOBALS_FILE.tmp"; then
  fail "PostgreSQL cluster globals dump failed"
fi

gzip -t "$SQL_FILE.tmp" || fail "database dump gzip integrity check failed"
gzip -t "$GLOBALS_FILE.tmp" || fail "cluster globals gzip integrity check failed"
[[ -s "$SQL_FILE.tmp" && -s "$GLOBALS_FILE.tmp" ]] || fail "backup artifact is empty"

SQL_SHA="$(sha256sum "$SQL_FILE.tmp" | awk '{print $1}')"
GLOBALS_SHA="$(sha256sum "$GLOBALS_FILE.tmp" | awk '{print $1}')"
mv "$SQL_FILE.tmp" "$SQL_FILE"
mv "$GLOBALS_FILE.tmp" "$GLOBALS_FILE"
cat > "$MANIFEST_FILE" <<EOF
database=$DB_NAME
postgres_server_version=$SERVER_VERSION
pg_dump_version=$PG_DUMP_VERSION
database_dump=database.sql.gz
database_dump_sha256=$SQL_SHA
cluster_globals=cluster-globals.sql.gz
cluster_globals_sha256=$GLOBALS_SHA
format=ci-pg17-logical-dump-plus-cluster-globals
EOF
chmod 600 "$SQL_FILE" "$GLOBALS_FILE" "$MANIFEST_FILE"

echo "✓ PostgreSQL 17 logical dump created: $SQL_FILE"
echo "✓ PostgreSQL cluster globals dump created: $GLOBALS_FILE"
echo "✓ SHA-256 database=$SQL_SHA globals=$GLOBALS_SHA"
