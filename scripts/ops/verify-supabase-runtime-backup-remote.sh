#!/usr/bin/env bash
set -Eeuo pipefail

# Verify an encrypted off-host Supabase PG17 + Storage backup on a separate
# restore host. The restore host uses a temporary Docker volume to rehearse Storage
# extraction; no production Docker daemon or source Storage volume access is required.

BACKUP_DIR="${1:-${SUPABASE_BACKUP_DIR:-/var/backups/conditera/supabase}}"
BACKUP_NAME="${2:?Usage: verify-supabase-runtime-backup.sh BACKUP_DIR BACKUP_NAME}"
TMP_DIR="$(mktemp -d)"
BACKUP_PATH="$BACKUP_DIR/$BACKUP_NAME"
MANIFEST="$TMP_DIR/manifest.txt"
RESTORE_STORAGE_VOLUME=""

fail() {
  echo "SUPABASE-RUNTIME-RESTORE-VERIFY FAILED: $*" >&2
  exit 1
}

cleanup() {
  if [[ -n "$RESTORE_STORAGE_VOLUME" ]]; then
    docker volume rm -f "$RESTORE_STORAGE_VOLUME" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT

command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"
command -v diff >/dev/null 2>&1 || fail "diff is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
command -v gzip >/dev/null 2>&1 || fail "gzip is required"
command -v age >/dev/null 2>&1 || fail "age is required to decrypt the backup bundle"
command -v node >/dev/null 2>&1 || fail "Node.js is required for full PostgreSQL restore verification"
command -v docker >/dev/null 2>&1 || fail "Docker is required on the restore host for isolated Storage volume verification"
docker info >/dev/null 2>&1 || fail "Docker daemon is unavailable on the restore host"
command -v psql >/dev/null 2>&1 || fail "PostgreSQL 17 psql client is required on the restore host"
PSQL_VERSION="$(psql --version)"
[[ "$(printf '%s' "$PSQL_VERSION" | awk '{print $NF}' | cut -d. -f1)" == "17" ]] || fail "restore host psql client must be PostgreSQL 17: $PSQL_VERSION"
node -e 'require.resolve("pg")' >/dev/null 2>&1 || fail "Node.js package pg must be installed in this repository checkout"
: "${BACKUP_AGE_IDENTITY_FILE:?BACKUP_AGE_IDENTITY_FILE must point to the private age identity on the restore host}"
[[ -f "$BACKUP_AGE_IDENTITY_FILE" ]] || fail "age identity file not found: $BACKUP_AGE_IDENTITY_FILE"
: "${BACKUP_DATABASE_URL:?BACKUP_DATABASE_URL must connect to the source PostgreSQL 17 cluster}"
: "${BACKUP_RESTORE_DATABASE_URL:?BACKUP_RESTORE_DATABASE_URL must connect to a separate PostgreSQL 17 cluster}"

# BACKUP_DIR can be a local directory or an S3 URI prefix. Download encrypted
# artifacts into a disposable work directory; never decrypt in persistent storage.
if [[ "$BACKUP_DIR" == s3://* ]]; then
  command -v aws >/dev/null 2>&1 || fail "AWS CLI is required to download the off-host bundle"
  S3_ARGS=()
  [[ -z "${BACKUP_S3_ENDPOINT:-}" ]] || S3_ARGS+=(--endpoint-url "$BACKUP_S3_ENDPOINT")
  export AWS_ACCESS_KEY_ID="${BACKUP_S3_ACCESS_KEY_ID:-${AWS_ACCESS_KEY_ID:-}}"
  export AWS_SECRET_ACCESS_KEY="${BACKUP_S3_SECRET_ACCESS_KEY:-${AWS_SECRET_ACCESS_KEY:-}}"
  export AWS_SESSION_TOKEN="${BACKUP_S3_SESSION_TOKEN:-${AWS_SESSION_TOKEN:-}}"
  REMOTE_URI="${BACKUP_DIR%/}/$BACKUP_NAME/"
  AWS_DEFAULT_REGION="${BACKUP_S3_REGION:-auto}" aws s3 cp "$REMOTE_URI" "$TMP_DIR/encrypted/" --recursive --only-show-errors "${S3_ARGS[@]}" \
    || fail "cannot download encrypted backup bundle from S3"
  BACKUP_PATH="$TMP_DIR/encrypted"
fi

for artifact in database.sql.gz.age cluster-globals.sql.gz.age storage-objects.tar.gz.age storage-files.sha256.age manifest.txt.age; do
  [[ -f "$BACKUP_PATH/$artifact" && -s "$BACKUP_PATH/$artifact" ]] || fail "encrypted backup artifact is missing: $artifact"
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
STORAGE_MANIFEST_NAME="$(manifest_value storage_file_manifest)"
GLOBALS_NAME="$(manifest_value cluster_globals)"
GLOBALS_ENCRYPTED_NAME="$(manifest_value cluster_globals_encrypted)"
EXPECTED_DB_SHA="$(manifest_value database_dump_sha256)"
EXPECTED_GLOBALS_SHA="$(manifest_value cluster_globals_sha256)"
EXPECTED_GLOBALS_ENCRYPTED_SHA="$(manifest_value cluster_globals_encrypted_sha256)"
EXPECTED_STORAGE_SHA="$(manifest_value storage_archive_sha256)"
EXPECTED_STORAGE_MANIFEST_SHA="$(manifest_value storage_file_manifest_sha256)"
EXPECTED_STORAGE_MANIFEST_ENCRYPTED_SHA="$(manifest_value storage_file_manifest_encrypted_sha256)"
EXPECTED_STORAGE_FILES_COUNT="$(manifest_value storage_files_count)"
EXPECTED_PG_VERSION="$(manifest_value postgres_server_version)"
[[ "$DB_NAME" == "database.sql.gz" ]] || fail "unexpected database artifact name in manifest"
[[ "$GLOBALS_NAME" == "cluster-globals.sql.gz" && "$GLOBALS_ENCRYPTED_NAME" == "cluster-globals.sql.gz.age" ]] || fail "unexpected PostgreSQL cluster-globals artifact names"
[[ "$STORAGE_NAME" == "storage-objects.tar.gz" ]] || fail "unexpected Storage artifact name in manifest"
[[ "$STORAGE_MANIFEST_NAME" == "storage-files.sha256" ]] || fail "unexpected Storage file manifest name in manifest"
[[ "$EXPECTED_STORAGE_FILES_COUNT" =~ ^[0-9]+$ ]] || fail "invalid Storage file count in manifest"
[[ "$EXPECTED_PG_VERSION" == 17.* ]] || fail "backup source is not PostgreSQL 17"

DB_FILE="$TMP_DIR/$DB_NAME"
STORAGE_FILE="$TMP_DIR/$STORAGE_NAME"
STORAGE_MANIFEST_FILE="$TMP_DIR/$STORAGE_MANIFEST_NAME"
GLOBALS_FILE="$TMP_DIR/$GLOBALS_NAME"
[[ -s "$DB_FILE" ]] || fail "database dump is missing or empty"
[[ -s "$GLOBALS_FILE" ]] || fail "cluster globals dump is missing or empty"
[[ -s "$STORAGE_FILE" ]] || fail "Storage archive is missing or empty"
[[ -f "$STORAGE_MANIFEST_FILE" ]] || fail "Storage per-file manifest is missing"
gzip -t "$GLOBALS_FILE" || fail "cluster globals gzip integrity check failed"

ACTUAL_DB_SHA="$(sha256sum "$DB_FILE" | awk '{print $1}')"
ACTUAL_GLOBALS_SHA="$(sha256sum "$GLOBALS_FILE" | awk '{print $1}')"
ACTUAL_GLOBALS_ENCRYPTED_SHA="$(sha256sum "$TMP_DIR/$GLOBALS_ENCRYPTED_NAME" | awk '{print $1}')"
ACTUAL_STORAGE_SHA="$(sha256sum "$STORAGE_FILE" | awk '{print $1}')"
ACTUAL_STORAGE_MANIFEST_SHA="$(sha256sum "$STORAGE_MANIFEST_FILE" | awk '{print $1}')"
ACTUAL_STORAGE_MANIFEST_ENCRYPTED_SHA="$(sha256sum "$BACKUP_PATH/storage-files.sha256.age" | awk '{print $1}')"
[[ "$ACTUAL_DB_SHA" == "$EXPECTED_DB_SHA" ]] || fail "database dump checksum mismatch"
[[ "$ACTUAL_GLOBALS_SHA" == "$EXPECTED_GLOBALS_SHA" ]] || fail "PostgreSQL cluster globals checksum mismatch"
[[ "$ACTUAL_GLOBALS_ENCRYPTED_SHA" == "$EXPECTED_GLOBALS_ENCRYPTED_SHA" ]] || fail "encrypted PostgreSQL cluster globals checksum mismatch"
[[ "$ACTUAL_STORAGE_SHA" == "$EXPECTED_STORAGE_SHA" ]] || fail "Storage archive checksum mismatch"
[[ "$ACTUAL_STORAGE_MANIFEST_SHA" == "$EXPECTED_STORAGE_MANIFEST_SHA" ]] || fail "Storage file manifest checksum mismatch"
[[ "$ACTUAL_STORAGE_MANIFEST_ENCRYPTED_SHA" == "$EXPECTED_STORAGE_MANIFEST_ENCRYPTED_SHA" ]] || fail "encrypted Storage file manifest checksum mismatch"
gzip -t "$DB_FILE" || fail "database dump gzip integrity check failed"
tar -tzf "$STORAGE_FILE" >/dev/null || fail "Storage archive cannot be listed"

echo "1/2: restore database dump into a separate PostgreSQL 17 cluster"
BACKUP_VERIFY_PATH="$DB_FILE" \
BACKUP_REQUIRE_FULL_RESTORE=true \
node scripts/ops/backup-verify-restore.mjs

echo "2/2: restore Storage archive into an isolated Docker volume and verify every file hash"
RESTORE_STORAGE_VOLUME="conditera_restore_storage_verify_$(date -u +%Y%m%d%H%M%S)_$"
docker volume create "$RESTORE_STORAGE_VOLUME" >/dev/null || fail "cannot create temporary Storage restore volume"
docker run --rm --network none \
  -v "$RESTORE_STORAGE_VOLUME:/restore" \
  -v "$STORAGE_FILE:/archive.tar.gz:ro" \
  alpine:3.21 sh -ec 'tar -xzf /archive.tar.gz -C /restore' \
  || fail "cannot extract Storage archive into the isolated restore volume"
docker run --rm --network none \
  -v "$RESTORE_STORAGE_VOLUME:/source:ro" \
  -v "$STORAGE_MANIFEST_FILE:/source.sha256:ro" \
  alpine:3.21 sh -ec 'cd /source && sha256sum -c /source.sha256' \
  || fail "restored Storage volume does not match the encrypted per-file SHA-256 manifest"
RESTORED_FILES_COUNT="$(docker run --rm --network none -v "$RESTORE_STORAGE_VOLUME:/source:ro" alpine:3.21 sh -ec 'find /source -type f | wc -l | tr -d " "')"
[[ "$RESTORED_FILES_COUNT" == "$EXPECTED_STORAGE_FILES_COUNT" ]] || fail "Storage file count mismatch"
echo "SUPABASE-RUNTIME-RESTORE-VERIFY: PASSED"
echo "database_schema_and_rows=verified"
echo "storage_volume=restored_and_hash_verified"
echo "storage_files=$RESTORED_FILES_COUNT"
RESTORE_TARGET_SAFE="$(node -e 'const u = new URL(process.argv[1]); u.username = ""; u.password = ""; u.search = ""; u.hash = ""; console.log(u.toString())' "$BACKUP_RESTORE_DATABASE_URL")"
echo "restore_target=$RESTORE_TARGET_SAFE"
echo "cluster_globals=encrypted_and_checksum_verified"
echo "NOTE: apply the verified cluster-globals dump under the restore runbook's role-conflict procedure before production cutover."
