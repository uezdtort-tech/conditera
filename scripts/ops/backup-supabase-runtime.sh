#!/usr/bin/env bash
set -Eeuo pipefail

# S3 and shadow-PG credentials must be injected into the host process environment.

# Atomic PostgreSQL database + cluster-global roles/grants + Supabase Storage backup.
# Every component is encrypted before the bundle is retained or uploaded off-host.
CONTAINER="${SUPABASE_DB_CONTAINER:-conditera-supabase-runtime}"
DB_NAME="${SUPABASE_DB_NAME:-conditera}"
DB_USER="${SUPABASE_DB_USER:-supabase_admin}"
STORAGE_CONTAINER="${SUPABASE_STORAGE_CONTAINER:-conditera-supabase-runtime}"
STORAGE_MOUNT="${SUPABASE_STORAGE_MOUNT:-/opt/supabase/services/storage/var/lib/storage}"
STORAGE_VOLUME=""
if [[ -n "${SUPABASE_STORAGE_VOLUME:-}" ]]; then
  STORAGE_VOLUME="$SUPABASE_STORAGE_VOLUME"
fi
BACKUP_DIR="${SUPABASE_BACKUP_DIR:-/var/backups/conditera/supabase}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASENAME="conditera-supabase-${TIMESTAMP}"
TMP_DIR="$BACKUP_DIR/.${BASENAME}.tmp"
FINAL_DIR="$BACKUP_DIR/$BASENAME"

fail() {
  echo "SUPABASE-RUNTIME-BACKUP FAILED: $*" >&2
  exit 1
}

cleanup() {
  if [[ -d "$TMP_DIR" ]]; then rm -rf -- "$TMP_DIR"; fi
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || fail "docker CLI is required"
command -v gzip >/dev/null 2>&1 || fail "gzip is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"
command -v date >/dev/null 2>&1 || fail "date is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"

docker inspect "$CONTAINER" >/dev/null 2>&1 || fail "database container not found: $CONTAINER"
[[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" == "true" ]] || fail "database container is not running"
docker inspect "$STORAGE_CONTAINER" >/dev/null 2>&1 || fail "Storage container not found: $STORAGE_CONTAINER"
if [[ -z "$STORAGE_VOLUME" ]]; then
  STORAGE_VOLUME="$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"${STORAGE_MOUNT}\"}}{{.Name}}{{end}}{{end}}" "$STORAGE_CONTAINER")"
fi
[[ -n "$STORAGE_VOLUME" ]] || fail "cannot resolve volume mounted at /opt/supabase/services/storage/var/lib/storage"
docker volume inspect "$STORAGE_VOLUME" >/dev/null 2>&1 || fail "Storage volume not found: $STORAGE_VOLUME"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
[[ ! -e "$FINAL_DIR" ]] || fail "backup destination already exists: $FINAL_DIR"
mkdir -m 700 "$TMP_DIR"

PG_CHROOT=(docker exec "$CONTAINER" sh -c 'export PGPASSWORD="${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}"; exec /usr/local/lib/supabase-runtime-poc/run-chroot.sh postgres 0:0 "$@"' sh)
SERVER_VERSION="$(
  "${PG_CHROOT[@]}" /usr/bin/psql -X -h 127.0.0.1 -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" -Atqc "SHOW server_version"
)" || fail "cannot query PostgreSQL over TCP/password authentication"

PG_DUMP_VERSION="$("${PG_CHROOT[@]}" /usr/bin/pg_dump --version)" || fail "pg_dump is unavailable in the PostgreSQL image rootfs"
PSQL_VERSION="$("${PG_CHROOT[@]}" /usr/bin/psql --version)" || fail "psql is unavailable in the PostgreSQL image rootfs"
[[ "${SERVER_VERSION%%.*}" == "17" ]] || fail "expected PostgreSQL 17 source, found $SERVER_VERSION"
[[ "$(printf '%s' "$PG_DUMP_VERSION" | awk '{print $NF}' | cut -d. -f1)" == "17" ]] \
  || fail "pg_dump client must be PostgreSQL 17: $PG_DUMP_VERSION"
[[ "$(printf '%s' "$PSQL_VERSION" | awk '{print $NF}' | cut -d. -f1)" == "17" ]] \
  || fail "psql client must be PostgreSQL 17: $PSQL_VERSION"
TABLE_COUNT="$(
  "${PG_CHROOT[@]}" /usr/bin/psql -X -h 127.0.0.1 -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" -Atqc \
    "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname = current_schema()"
)" || fail "cannot count user tables"

DB_FILE="$TMP_DIR/database.sql.gz"
GLOBALS_FILE="$TMP_DIR/cluster-globals.sql.gz"
STORAGE_FILE="$TMP_DIR/storage-objects.tar.gz"
STORAGE_FILES_MANIFEST="$TMP_DIR/storage-files.sha256"

echo "Creating PostgreSQL logical dump over TCP: $DB_NAME@$CONTAINER"
if ! "${PG_CHROOT[@]}" /usr/bin/pg_dump -h 127.0.0.1 --username="$DB_USER" --dbname="$DB_NAME" --no-owner --no-privileges --format=plain | gzip -c > "$DB_FILE"; then
  fail "database pg_dump pipeline failed"
fi
gzip -t "$DB_FILE" || fail "database dump gzip integrity check failed"
[[ -s "$DB_FILE" ]] || fail "database dump is empty"

# Preserve PostgreSQL roles and cluster-level grants for a complete recovery.
if ! "${PG_CHROOT[@]}" /usr/bin/pg_dumpall --host=127.0.0.1 --port=5432 --username="$DB_USER" --no-password --globals-only | gzip -c > "$GLOBALS_FILE"; then
  fail "PostgreSQL cluster globals dump failed"
fi
gzip -t "$GLOBALS_FILE" || fail "cluster globals gzip integrity check failed"
[[ -s "$GLOBALS_FILE" ]] || fail "cluster globals dump is empty"

echo "Creating Supabase Storage object archive from volume: $STORAGE_VOLUME"
docker run --rm \
  -v "$STORAGE_VOLUME:/source:ro" \
  -v "$TMP_DIR:/backup" \
  alpine:3.21 \
  sh -ec 'tar -czf /backup/storage-objects.tar.gz -C /source .'
[[ -s "$STORAGE_FILE" ]] || fail "Storage archive is empty"
docker run --rm -v "$TMP_DIR:/backup:ro" alpine:3.21 sh -ec 'tar -tzf /backup/storage-objects.tar.gz >/dev/null' \
  || fail "Storage archive integrity check failed"

# Per-file hashes allow an isolated restore host to verify every Storage object.
if ! docker run --rm -v "$STORAGE_VOLUME:/source:ro" alpine:3.21 \
  sh -ec 'cd /source && find . -type f -exec sha256sum {} \; | sort' > "$STORAGE_FILES_MANIFEST"; then
  fail "cannot create Storage per-file checksum manifest"
fi
[[ -f "$STORAGE_FILES_MANIFEST" ]] || fail "Storage per-file checksum manifest was not created"

DB_SHA="$(sha256sum "$DB_FILE" | awk '{print $1}')"
GLOBALS_SHA="$(sha256sum "$GLOBALS_FILE" | awk '{print $1}')"
STORAGE_SHA="$(sha256sum "$STORAGE_FILE" | awk '{print $1}')"
STORAGE_FILES_SHA="$(sha256sum "$STORAGE_FILES_MANIFEST" | awk '{print $1}')"
DB_SIZE="$(wc -c < "$DB_FILE" | tr -d ' ')"
GLOBALS_SIZE="$(wc -c < "$GLOBALS_FILE" | tr -d ' ')"
STORAGE_SIZE="$(wc -c < "$STORAGE_FILE" | tr -d ' ')"
STORAGE_FILES_SIZE="$(wc -c < "$STORAGE_FILES_MANIFEST" | tr -d ' ')"
STORAGE_FILES_COUNT="$(wc -l < "$STORAGE_FILES_MANIFEST" | tr -d ' ')"

cat > "$TMP_DIR/manifest.txt" <<EOF
created_utc=$TIMESTAMP
database_container=$CONTAINER
database=$DB_NAME
database_user=$DB_USER
postgres_server_version=$SERVER_VERSION
pg_dump_version=$PG_DUMP_VERSION
user_tables=$TABLE_COUNT
database_dump=database.sql.gz
database_dump_bytes=$DB_SIZE
database_dump_sha256=$DB_SHA
storage_volume=$STORAGE_VOLUME
storage_archive=storage-objects.tar.gz
storage_archive_bytes=$STORAGE_SIZE
storage_archive_sha256=$STORAGE_SHA
storage_file_manifest=storage-files.sha256
storage_file_manifest_encrypted=storage-files.sha256.age
storage_file_manifest_bytes=$STORAGE_FILES_SIZE
storage_file_manifest_sha256=$STORAGE_FILES_SHA
storage_files_count=$STORAGE_FILES_COUNT
cluster_globals=cluster-globals.sql.gz
cluster_globals_encrypted=cluster-globals.sql.gz.age
cluster_globals_bytes=$GLOBALS_SIZE
cluster_globals_sha256=$GLOBALS_SHA
format=postgresql-plain-sql-gzip+cluster-globals-gzip+supabase-storage-tar-gzip
database_roles=INCLUDED
database_acl=NOT_INCLUDED
EOF
chmod 600 "$DB_FILE" "$GLOBALS_FILE" "$STORAGE_FILE" "$STORAGE_FILES_MANIFEST" "$TMP_DIR/manifest.txt"

# Encrypt every artifact before persistent storage or off-host upload. The
# private age identity is never required on the production backup host.
: "${BACKUP_AGE_RECIPIENT:?BACKUP_AGE_RECIPIENT is required}"
command -v age >/dev/null 2>&1 || fail "age is required for client-side backup encryption"
age -r "$BACKUP_AGE_RECIPIENT" -o "$TMP_DIR/database.sql.gz.age" "$DB_FILE" || fail "database dump encryption failed"
age -r "$BACKUP_AGE_RECIPIENT" -o "$TMP_DIR/cluster-globals.sql.gz.age" "$GLOBALS_FILE" || fail "cluster globals encryption failed"
GLOBALS_AGE_SHA="$(sha256sum "$TMP_DIR/cluster-globals.sql.gz.age" | awk '{print $1}')"
printf "cluster_globals_encrypted_sha256=%s\n" "$GLOBALS_AGE_SHA" >> "$TMP_DIR/manifest.txt"
age -r "$BACKUP_AGE_RECIPIENT" -o "$TMP_DIR/storage-objects.tar.gz.age" "$STORAGE_FILE" || fail "Storage archive encryption failed"
age -r "$BACKUP_AGE_RECIPIENT" -o "$TMP_DIR/storage-files.sha256.age" "$STORAGE_FILES_MANIFEST" || fail "Storage file manifest encryption failed"
STORAGE_FILES_AGE_SHA="$(sha256sum "$TMP_DIR/storage-files.sha256.age" | awk '{print $1}')"
printf "storage_file_manifest_encrypted_sha256=%s\n" "$STORAGE_FILES_AGE_SHA" >> "$TMP_DIR/manifest.txt"
age -r "$BACKUP_AGE_RECIPIENT" -o "$TMP_DIR/manifest.txt.age" "$TMP_DIR/manifest.txt" || fail "manifest encryption failed"
rm -f "$DB_FILE" "$GLOBALS_FILE" "$STORAGE_FILE" "$STORAGE_FILES_MANIFEST" "$TMP_DIR/manifest.txt"
chmod 600 "$TMP_DIR/"*.age
mv "$TMP_DIR" "$FINAL_DIR"

# A local Docker volume is not an off-host backup. Production runs must upload
# the complete bundle to independent S3-compatible storage before reporting success.
S3_BUCKET="${BACKUP_S3_BUCKET:-}"
S3_PREFIX="${BACKUP_S3_PREFIX:-conditera/supabase}"
S3_ENDPOINT="${BACKUP_S3_ENDPOINT:-${AWS_ENDPOINT_URL:-}}"
S3_REGION="${BACKUP_S3_REGION:-${AWS_REGION:-us-east-1}}"
export AWS_ACCESS_KEY_ID="${BACKUP_S3_ACCESS_KEY_ID:-${AWS_ACCESS_KEY_ID:-}}"
export AWS_SECRET_ACCESS_KEY="${BACKUP_S3_SECRET_ACCESS_KEY:-${AWS_SECRET_ACCESS_KEY:-}}"
if [[ -z "$S3_BUCKET" ]]; then
  [[ "${BACKUP_ALLOW_LOCAL_ONLY:-false}" == "true" ]] || fail "BACKUP_S3_BUCKET is required; set BACKUP_ALLOW_LOCAL_ONLY=true only for an explicitly local development backup"
  echo "WARNING: local-only backup explicitly allowed; this is NOT an off-host production backup." >&2
else
  command -v aws >/dev/null 2>&1 || fail "AWS CLI is required for off-host backup upload"
  S3_ARGS=()
  [[ -z "$S3_ENDPOINT" ]] || S3_ARGS+=(--endpoint-url "$S3_ENDPOINT")
  REMOTE_URI="s3://$S3_BUCKET/$S3_PREFIX/$BASENAME/"
  echo "Uploading complete database + Storage bundle to $REMOTE_URI"
  AWS_DEFAULT_REGION="$S3_REGION" aws s3 cp "$FINAL_DIR/" "$REMOTE_URI" --recursive --only-show-errors "${S3_ARGS[@]}" \
    || fail "off-host S3 upload failed"
  AWS_DEFAULT_REGION="$S3_REGION" aws s3 cp "${REMOTE_URI}manifest.txt.age" - --only-show-errors "${S3_ARGS[@]}" | cmp - "$FINAL_DIR/manifest.txt.age" \
    || fail "remote manifest verification failed"
  REMOTE_OBJECTS="$(AWS_DEFAULT_REGION="$S3_REGION" aws s3 ls "$REMOTE_URI" --recursive "${S3_ARGS[@]}")" \
    || fail "cannot list uploaded S3 backup objects"
  for artifact in database.sql.gz.age cluster-globals.sql.gz.age storage-objects.tar.gz.age storage-files.sha256.age manifest.txt.age; do
    grep -Fq "$artifact" <<< "$REMOTE_OBJECTS" || fail "uploaded S3 backup is missing $artifact"
  done
  echo "off_host_backup=$REMOTE_URI"
fi
trap - EXIT

echo "SUPABASE-RUNTIME-BACKUP: CREATED"
echo "directory=$FINAL_DIR"
echo "database_sha256=$DB_SHA"
echo "cluster_globals_sha256=$GLOBALS_SHA"
echo "storage_sha256=$STORAGE_SHA"
echo "storage_files=$STORAGE_FILES_COUNT"
echo "Restore cluster globals before restoring application data; review role ownership and password policy."
