#!/usr/bin/env bash
set -Eeuo pipefail

# S3 and shadow-PG credentials must be injected into the host process environment.

# Verify the two artifacts produced by backup-supabase-runtime.sh:
# 1) restore the SQL database dump into a separate PostgreSQL cluster and compare
#    schema/table sets and exact row counts;
# 2) extract the Storage archive into a disposable Docker volume and compare
#    SHA-256 hashes of every file against the source Storage volume.
#
# Required for the database restore:
#   DIRECT_DATABASE_URL (or PGURL/DATABASE_URL)
#   BACKUP_RESTORE_DATABASE_URL (must point to a separate PG cluster)
# Optional:
#   BACKUP_RESTORE_PSQL_URL, BACKUP_STORAGE_VOLUME
BACKUP_DIR="${1:-${SUPABASE_BACKUP_DIR:-/var/backups/conditera/supabase}}"
BACKUP_NAME="${2:?Usage: verify-supabase-runtime-backup.sh BACKUP_DIR BACKUP_NAME}"
STORAGE_CONTAINER="${SUPABASE_STORAGE_CONTAINER:-conditera-supabase-runtime}"
STORAGE_MOUNT="${SUPABASE_STORAGE_MOUNT:-/opt/supabase/services/storage/var/lib/storage}"
STORAGE_VOLUME=""
if [[ -n "${SUPABASE_STORAGE_VOLUME:-}" ]]; then
  STORAGE_VOLUME="$SUPABASE_STORAGE_VOLUME"
fi
RESTORE_VOLUME="conditera_storage_restore_verify_$$"
TMP_DIR="$(mktemp -d)"
BACKUP_PATH="$BACKUP_DIR/$BACKUP_NAME"
MANIFEST="$TMP_DIR/manifest.txt"

fail() {
  echo "SUPABASE-RUNTIME-RESTORE-VERIFY FAILED: $*" >&2
  exit 1
}

cleanup() {
  docker volume rm -f "$RESTORE_VOLUME" >/dev/null 2>&1 || true
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || fail "docker CLI is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"
command -v diff >/dev/null 2>&1 || fail "diff is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
command -v age >/dev/null 2>&1 || fail "age is required to decrypt the backup bundle"
: "${BACKUP_AGE_IDENTITY_FILE:?BACKUP_AGE_IDENTITY_FILE must point to the private age identity on the restore host}"
[[ -f "$BACKUP_AGE_IDENTITY_FILE" ]] || fail "age identity file not found: $BACKUP_AGE_IDENTITY_FILE"

# BACKUP_DIR can be a local directory or an S3 URI prefix. Download encrypted
# artifacts into a disposable work directory; never decrypt in the persistent backup location.
if [[ "$BACKUP_DIR" == s3://* ]]; then
  command -v aws >/dev/null 2>&1 || fail "AWS CLI is required to download the off-host bundle"
  S3_ARGS=()
  [[ -z "${BACKUP_S3_ENDPOINT:-}" ]] || S3_ARGS+=(--endpoint-url "$BACKUP_S3_ENDPOINT")
  REMOTE_URI="${BACKUP_DIR%/}/$BACKUP_NAME/"
  AWS_DEFAULT_REGION="${BACKUP_S3_REGION:-auto}" aws s3 cp "$REMOTE_URI" "$TMP_DIR/encrypted/" --recursive --only-show-errors "${S3_ARGS[@]}" \
    || fail "cannot download encrypted backup bundle from S3"
  BACKUP_PATH="$TMP_DIR/encrypted"
fi

for artifact in database.sql.gz.age cluster-globals.sql.gz.age storage-objects.tar.gz.age storage-files.sha256.age manifest.txt.age; do
  [[ -s "$BACKUP_PATH/$artifact" ]] || fail "encrypted backup artifact is missing: $artifact"
done
age -d -i "$BACKUP_AGE_IDENTITY_FILE" -o "$MANIFEST" "$BACKUP_PATH/manifest.txt.age" || fail "cannot decrypt backup manifest"
age -d -i "$BACKUP_AGE_IDENTITY_FILE" -o "$TMP_DIR/database.sql.gz" "$BACKUP_PATH/database.sql.gz.age" || fail "cannot decrypt database dump"
age -d -i "$BACKUP_AGE_IDENTITY_FILE" -o "$TMP_DIR/cluster-globals.sql.gz" "$BACKUP_PATH/cluster-globals.sql.gz.age" || fail "cannot decrypt PostgreSQL cluster globals"
cp -- "$BACKUP_PATH/cluster-globals.sql.gz.age" "$TMP_DIR/cluster-globals.sql.gz.age"
age -d -i "$BACKUP_AGE_IDENTITY_FILE" -o "$TMP_DIR/storage-objects.tar.gz" "$BACKUP_PATH/storage-objects.tar.gz.age" || fail "cannot decrypt Storage archive"
age -d -i "$BACKUP_AGE_IDENTITY_FILE" -o "$TMP_DIR/storage-files.sha256" "$BACKUP_PATH/storage-files.sha256.age" || fail "cannot decrypt Storage file manifest"

manifest_value() {
  local key="$1"
  sed -n "s/^$key=//p" "$MANIFEST" | head -n 1
}

DB_NAME="$(manifest_value database_dump)"
STORAGE_NAME="$(manifest_value storage_archive)"
GLOBALS_NAME="$(manifest_value cluster_globals)"
GLOBALS_ENCRYPTED_NAME="$(manifest_value cluster_globals_encrypted)"
STORAGE_MANIFEST_NAME="$(manifest_value storage_file_manifest)"
EXPECTED_DB_SHA="$(manifest_value database_dump_sha256)"
EXPECTED_GLOBALS_SHA="$(manifest_value cluster_globals_sha256)"
EXPECTED_GLOBALS_ENCRYPTED_SHA="$(manifest_value cluster_globals_encrypted_sha256)"
EXPECTED_STORAGE_SHA="$(manifest_value storage_archive_sha256)"
EXPECTED_STORAGE_MANIFEST_SHA="$(manifest_value storage_file_manifest_sha256)"
EXPECTED_PG_VERSION="$(manifest_value postgres_server_version)"
[[ "$DB_NAME" == "database.sql.gz" ]] || fail "unexpected database artifact name in manifest"
[[ "$GLOBALS_NAME" == "cluster-globals.sql.gz" && "$GLOBALS_ENCRYPTED_NAME" == "cluster-globals.sql.gz.age" ]] || fail "unexpected PostgreSQL cluster-globals artifact names"
[[ "$STORAGE_NAME" == "storage-objects.tar.gz" ]] || fail "unexpected Storage artifact name in manifest"
[[ "$STORAGE_MANIFEST_NAME" == "storage-files.sha256" ]] || fail "unexpected Storage file manifest name in manifest"
[[ "$EXPECTED_PG_VERSION" =~ ^(15|16|17)\. ]] || fail "backup source must be PostgreSQL 15, 16 or 17; newer sources need a separate compatibility plan"

DB_FILE="$TMP_DIR/$DB_NAME"
STORAGE_FILE="$TMP_DIR/$STORAGE_NAME"
GLOBALS_FILE="$TMP_DIR/$GLOBALS_NAME"
STORAGE_MANIFEST_FILE="$TMP_DIR/$STORAGE_MANIFEST_NAME"
[[ -s "$DB_FILE" ]] || fail "database dump is missing or empty"
[[ -s "$GLOBALS_FILE" ]] || fail "cluster globals dump is missing or empty"
[[ -s "$STORAGE_FILE" ]] || fail "Storage archive is missing or empty"
[[ -f "$STORAGE_MANIFEST_FILE" ]] || fail "Storage per-file manifest is missing"

ACTUAL_DB_SHA="$(sha256sum "$DB_FILE" | awk '{print $1}')"
ACTUAL_GLOBALS_SHA="$(sha256sum "$GLOBALS_FILE" | awk '{print $1}')"
ACTUAL_GLOBALS_ENCRYPTED_SHA="$(sha256sum "$TMP_DIR/$GLOBALS_ENCRYPTED_NAME" | awk '{print $1}')"
ACTUAL_STORAGE_SHA="$(sha256sum "$STORAGE_FILE" | awk '{print $1}')"
ACTUAL_STORAGE_MANIFEST_SHA="$(sha256sum "$STORAGE_MANIFEST_FILE" | awk '{print $1}')"
[[ "$ACTUAL_DB_SHA" == "$EXPECTED_DB_SHA" ]] || fail "database dump checksum mismatch"
[[ "$ACTUAL_GLOBALS_SHA" == "$EXPECTED_GLOBALS_SHA" ]] || fail "PostgreSQL cluster globals checksum mismatch"
[[ "$ACTUAL_GLOBALS_ENCRYPTED_SHA" == "$EXPECTED_GLOBALS_ENCRYPTED_SHA" ]] || fail "encrypted PostgreSQL cluster globals checksum mismatch"
[[ "$ACTUAL_STORAGE_SHA" == "$EXPECTED_STORAGE_SHA" ]] || fail "Storage archive checksum mismatch"
[[ "$ACTUAL_STORAGE_MANIFEST_SHA" == "$EXPECTED_STORAGE_MANIFEST_SHA" ]] || fail "Storage file manifest checksum mismatch"
gzip -t "$DB_FILE" || fail "database dump gzip integrity check failed"
gzip -t "$GLOBALS_FILE" || fail "cluster globals gzip integrity check failed"
tar -tzf "$STORAGE_FILE" >/dev/null || fail "Storage archive cannot be listed"

echo "1/2: restore database dump into a separate PostgreSQL cluster"
: "${BACKUP_RESTORE_DATABASE_URL:?BACKUP_RESTORE_DATABASE_URL is required}"
BACKUP_VERIFY_PATH="$DB_FILE" \
BACKUP_REQUIRE_FULL_RESTORE=true \
node scripts/ops/backup-verify-restore.mjs

echo "2/2: restore Storage archive into a disposable volume"
docker inspect "$STORAGE_CONTAINER" >/dev/null 2>&1 || fail "Storage container not found: $STORAGE_CONTAINER"
if [[ -z "$STORAGE_VOLUME" ]]; then
  STORAGE_VOLUME="$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"${STORAGE_MOUNT}\"}}{{.Name}}{{end}}{{end}}" "$STORAGE_CONTAINER")"
fi
[[ -n "$STORAGE_VOLUME" ]] || fail "cannot resolve volume mounted at /opt/supabase/services/storage/var/lib/storage"
docker volume inspect "$STORAGE_VOLUME" >/dev/null 2>&1 || fail "source Storage volume not found: $STORAGE_VOLUME"
docker volume create "$RESTORE_VOLUME" >/dev/null
docker run --rm \
  -v "$RESTORE_VOLUME:/restore" \
  -v "$TMP_DIR:/backup:ro" \
  alpine:3.21 sh -ec 'tar -xzf /backup/storage-objects.tar.gz -C /restore'

docker run --rm -v "$STORAGE_VOLUME:/data:ro" alpine:3.21 \
  sh -ec 'cd /data && find . -type f -exec sha256sum {} \; | sort' > "$TMP_DIR/source.sha256"
docker run --rm -v "$RESTORE_VOLUME:/data:ro" alpine:3.21 \
  sh -ec 'cd /data && find . -type f -exec sha256sum {} \; | sort' > "$TMP_DIR/restore.sha256"
if ! diff -u "$TMP_DIR/source.sha256" "$TMP_DIR/restore.sha256"; then
  fail "restored Storage objects differ from source volume"
fi

SOURCE_FILES="$(wc -l < "$TMP_DIR/source.sha256" | tr -d ' ')"
echo "SUPABASE-RUNTIME-RESTORE-VERIFY: PASSED"
echo "database_schema_and_rows=verified"
echo "storage_objects=verified"
echo "storage_files=$SOURCE_FILES"
echo "cluster_globals=encrypted_and_checksum_verified"
echo "NOTE: apply the verified cluster-globals dump under the restore runbook's role-conflict procedure before production cutover."
