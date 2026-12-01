#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# Decrypts a production backup only into a private temporary directory, verifies
# every plaintext/encrypted artifact, then runs the isolated PostgreSQL 17
# restore verifier. The original encrypted bundle is never modified.
BUNDLE_DIR="\${1:?Usage: verify-encrypted-supabase-backup.sh <encrypted-backup-directory>}"
IDENTITY="\${BACKUP_AGE_IDENTITY_FILE:?BACKUP_AGE_IDENTITY_FILE must point to the private age identity}"
SCRIPT_DIR="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")" && pwd)"
TMP_DIR="$(mktemp -d "\${TMPDIR:-/tmp}/conditera-backup-verify.XXXXXXXX")"

fail() {
  echo "SUPABASE-BACKUP-VERIFY FAILED: $*" >&2
  exit 1
}
cleanup() {
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT

command -v age >/dev/null 2>&1 || fail "age is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"
command -v gzip >/dev/null 2>&1 || fail "gzip is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
command -v node >/dev/null 2>&1 || fail "node is required"
[[ -d "$BUNDLE_DIR" ]] || fail "backup directory does not exist: $BUNDLE_DIR"
[[ -f "$IDENTITY" ]] || fail "age identity file does not exist"
[[ -f "$BUNDLE_DIR/manifest.txt.age" ]] || fail "encrypted manifest is missing"

age -d -i "$IDENTITY" -o "$TMP_DIR/manifest.txt" "$BUNDLE_DIR/manifest.txt.age" \
  || fail "cannot decrypt backup manifest"

manifest_value() {
  awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; found=1; exit } END { if (!found) exit 1 }' "$TMP_DIR/manifest.txt"
}

[[ "$(manifest_value database)" == "conditera" ]] || fail "manifest database must be conditera"
[[ "$(manifest_value format)" == "postgresql-plain-sql-gzip+cluster-globals-gzip+supabase-storage-tar-gzip" ]] \
  || fail "unsupported or incomplete backup format"
[[ "$(manifest_value database_dump)" == "database.sql.gz" ]] || fail "unexpected database dump name"
[[ "$(manifest_value cluster_globals)" == "cluster-globals.sql.gz" ]] || fail "unexpected cluster globals name"
[[ "$(manifest_value cluster_globals_encrypted)" == "cluster-globals.sql.gz.age" ]] || fail "unexpected encrypted globals name"
[[ "$(manifest_value storage_archive)" == "storage-objects.tar.gz" ]] || fail "unexpected Storage archive name"
[[ "$(manifest_value postgres_server_version)" == 17.* ]] || fail "backup source is not PostgreSQL 17"

for artifact in database.sql.gz.age cluster-globals.sql.gz.age storage-objects.tar.gz.age; do
  [[ -s "$BUNDLE_DIR/$artifact" ]] || fail "encrypted artifact is missing or empty: $artifact"
done

age -d -i "$IDENTITY" -o "$TMP_DIR/database.sql.gz" "$BUNDLE_DIR/database.sql.gz.age" \
  || fail "database dump decryption failed"
age -d -i "$IDENTITY" -o "$TMP_DIR/cluster-globals.sql.gz" "$BUNDLE_DIR/cluster-globals.sql.gz.age" \
  || fail "cluster globals decryption failed"
age -d -i "$IDENTITY" -o "$TMP_DIR/storage-objects.tar.gz" "$BUNDLE_DIR/storage-objects.tar.gz.age" \
  || fail "Storage archive decryption failed"
cp -- "$BUNDLE_DIR/cluster-globals.sql.gz.age" "$TMP_DIR/cluster-globals.sql.gz.age"

verify_sha() {
  local file="$1" key="$2" expected actual
  expected="$(manifest_value "$key")" || fail "manifest checksum is missing: $key"
  [[ "$expected" =~ ^[a-f0-9]{64}$ ]] || fail "invalid SHA-256 in manifest: $key"
  actual="$(sha256sum "$file" | awk '{print $1}')"
  [[ "$actual" == "$expected" ]] || fail "SHA-256 mismatch: $key"
  echo "✓ SHA-256 $key"
}

verify_sha "$TMP_DIR/database.sql.gz" database_dump_sha256
verify_sha "$TMP_DIR/cluster-globals.sql.gz" cluster_globals_sha256
verify_sha "$TMP_DIR/cluster-globals.sql.gz.age" cluster_globals_encrypted_sha256
verify_sha "$TMP_DIR/storage-objects.tar.gz" storage_archive_sha256

gzip -t "$TMP_DIR/database.sql.gz" || fail "database dump gzip integrity check failed"
gzip -t "$TMP_DIR/cluster-globals.sql.gz" || fail "cluster globals gzip integrity check failed"
gzip -t "$TMP_DIR/storage-objects.tar.gz" || fail "Storage archive gzip integrity check failed"
tar -tzf "$TMP_DIR/storage-objects.tar.gz" >/dev/null || fail "Storage archive cannot be listed"

echo "✓ encrypted PostgreSQL 17 + cluster globals + Supabase Storage bundle verified"
echo "Starting isolated restore verification; BACKUP_RESTORE_DATABASE_URL must target a separate PG17 cluster."
BACKUP_VERIFY_PATH="$TMP_DIR/database.sql.gz" node "$SCRIPT_DIR/backup-verify-restore.mjs"
