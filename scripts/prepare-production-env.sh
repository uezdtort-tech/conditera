#!/usr/bin/env bash
# Idempotently prepare local production env files for the PG17 single-container topology.
# Generates only application/runtime secrets. It never invents third-party provider credentials.
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

command -v git >/dev/null 2>&1 || { echo "ОШИБКА: требуется Git." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "ОШИБКА: требуется Node.js для генерации Web Push VAPID keys." >&2; exit 1; }
git check-ignore -q .env.production || { echo "ОШИБКА: .env.production не защищён .gitignore." >&2; exit 1; }
git check-ignore -q .env.supabase-runtime || { echo "ОШИБКА: .env.supabase-runtime не защищён .gitignore." >&2; exit 1; }
git check-ignore -q .secrets/n8n_encryption_key || { echo "ОШИБКА: .secrets/n8n_encryption_key не защищён .gitignore." >&2; exit 1; }

[[ -f .env.production ]] || cp .env.production.example .env.production
[[ -f .env.supabase-runtime ]] || cp .env.supabase-runtime.example .env.supabase-runtime

python3 <<'PY'
from pathlib import Path
import base64
import hashlib
import hmac
import json
import secrets
import time
import subprocess
import re

def read_lines(path):
    return Path(path).read_text(encoding="utf-8").splitlines()

def parse(lines):
    values = {}
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values

def needs_value(value):
    return not value or "CHANGE_ME" in value or value.startswith("stub_")

def upsert(path, generated, force_keys=()):
    lines = read_lines(path)
    seen = set()
    output = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in line:
            output.append(line)
            continue
        key, _ = line.split("=", 1)
        key = key.strip()
        seen.add(key)
        current = parse([line]).get(key, "")
        if key in generated and (key in force_keys or needs_value(current)):
            output.append(f"{key}={generated[key]}")
        else:
            output.append(line)
    for key, value in generated.items():
        if key not in seen:
            output.append(f"{key}={value}")
    Path(path).write_text("\n".join(output) + "\n", encoding="utf-8")
    Path(path).chmod(0o600)
    return parse(output)

def random_hex(size):
    return secrets.token_hex(size)

# A production JWT signing secret must be a full 256-bit random hex value.
# Older local deployments used a human-readable demo secret; rotate it automatically
# and re-sign the dependent Supabase anon/service-role JWTs in the same operation.
existing_app = parse(read_lines(".env.production"))
previous_jwt_secret = existing_app.get("JWT_SECRET", "")
weak_jwt_values = {
    "your-super-secret-jwt-token-with-at-least-32-characters-long",
    "e2e_test_jwt_secret_32_chars_min_aaaaaaaaaa",
    "ci-only-conditera-jwt-secret-32-bytes-minimum",
    "ci-refresh-secret-which-is-not-used-for-real-auth",
    "0123456789abcdef" * 4,
}
invalid_jwt_keys = {
    key for key in ("JWT_SECRET",)
    if not re.fullmatch(r"[0-9a-fA-F]{64}", existing_app.get(key, ""))
       or existing_app.get(key, "") in weak_jwt_values
}

app_generated = {
    "POSTGRES_PASSWORD": random_hex(32),
    "JWT_SECRET": random_hex(32),
    "TFA_ENCRYPTION_KEY": random_hex(32),
    "CRON_SECRET": random_hex(32),
    "BOT_SECRET": random_hex(32),
    "TELEGRAM_WEBHOOK_SECRET": random_hex(32),
    "N8N_WEBHOOK_SECRET": random_hex(32),
    "IP_HASH_SALT": random_hex(32),
    "BACKUP_RESTORE_PASSWORD": random_hex(32),
    "MEILI_MASTER_KEY": random_hex(32),
    "ENCRYPTOR_KEY": random_hex(32),
    "SECRET_KEY_BASE": random_hex(32),
    "SIMPLEX_BRIDGE_API_KEY": random_hex(32),
}
app = upsert(".env.production", app_generated, force_keys=invalid_jwt_keys)
rotated_jwt_secret = app.get("JWT_SECRET", "") != previous_jwt_secret

def b64url(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")

def sign_jwt(role, secret):
    header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    now = int(time.time())
    payload = b64url(json.dumps({
        "iss": "supabase",
        "role": role,
        "iat": now,
        "exp": now + 315360000,
    }, separators=(",", ":")).encode())
    signing_input = f"{header}.{payload}"
    signature = b64url(hmac.new(secret.encode(), signing_input.encode(), hashlib.sha256).digest())
    return f"{signing_input}.{signature}"

jwt_generated = {
    "NEXT_PUBLIC_SUPABASE_ANON_KEY": sign_jwt("anon", app["JWT_SECRET"]),
    "SUPABASE_SERVICE_ROLE_KEY": sign_jwt("service_role", app["JWT_SECRET"]),
}
force_jwt_keys = {"NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"} if rotated_jwt_secret else set()
app = upsert(".env.production", jwt_generated, force_keys=force_jwt_keys)

if needs_value(app.get("VAPID_PUBLIC_KEY", "")) or needs_value(app.get("VAPID_PRIVATE_KEY", "")):
    vapid_code = """
const { createECDH } = require('node:crypto');
const ecdh = createECDH('prime256v1');
ecdh.generateKeys();
console.log(ecdh.getPublicKey(null, 'uncompressed').toString('base64url'));
console.log(ecdh.getPrivateKey().toString('base64url'));
"""
    public_key, private_key = subprocess.check_output(["node", "-e", vapid_code], text=True).splitlines()
    app = upsert(".env.production", {
        "VAPID_PUBLIC_KEY": public_key,
        "VAPID_PRIVATE_KEY": private_key,
    })

runtime_generated = {
    "APP_DATABASE_PASSWORD": random_hex(32),
    "BACKUP_DATABASE_PASSWORD": random_hex(32),
    "N8N_ENCRYPTION_KEY": random_hex(32),
    "SUPABASE_SECRET_KEY_BASE": random_hex(32),
    "PG_META_CRYPTO_KEY": random_hex(16),
    "REALTIME_DB_ENC_KEY": random_hex(8),
    "REALTIME_DB_ENC_KEY_GCM": random_hex(16),
}
runtime = upsert(".env.supabase-runtime", runtime_generated)

import re
n8n_encryption_key = runtime.get("N8N_ENCRYPTION_KEY", "")
if not re.fullmatch(r"[0-9a-fA-F]{64}", n8n_encryption_key):
    raise SystemExit("ОШИБКА: N8N_ENCRYPTION_KEY должен содержать 64 шестнадцатеричных символа.")

# Keep the n8n encryption key out of the web container's .env.production.
# Docker Compose mounts this file as a read-only secret into the n8n container.
secrets_dir = Path(".secrets")
secrets_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
secrets_dir.chmod(0o700)
n8n_key_file = secrets_dir / "n8n_encryption_key"
n8n_key_file.write_text(n8n_encryption_key + "\n", encoding="utf-8")
n8n_key_file.chmod(0o644)

required_external = [
    ("SMTP_USER", app), ("SMTP_PASSWORD", app),
    ("YANDEX_CLIENT_ID", app), ("YANDEX_CLIENT_SECRET", app),
    ("GOOGLE_CLIENT_ID", app), ("GOOGLE_CLIENT_SECRET", app),
    ("VK_CLIENT_ID", app), ("VK_CLIENT_SECRET", app), ("YOOKASSA_SHOP_ID", app),
    ("YOOKASSA_SECRET_KEY", app), ("TELEGRAM_BOT_TOKEN", app),
    ("BACKUP_S3_ENDPOINT", app), ("BACKUP_S3_BUCKET", app),
    ("BACKUP_S3_ACCESS_KEY_ID", app), ("BACKUP_S3_SECRET_ACCESS_KEY", app),
    ("TELEGRAM_CHANNEL_ID", app),
    ("NEXT_PUBLIC_SUPPORT_EMAIL", app), ("NEXT_PUBLIC_PRIVACY_EMAIL", app),
    ("CONTACT_NOTIFICATION_EMAIL", app), ("NEXT_PUBLIC_LEGAL_NAME", app),
    ("NEXT_PUBLIC_COMPANY_INN", app), ("NEXT_PUBLIC_COMPANY_OGRN", app),
    ("NEXT_PUBLIC_LEGAL_ADDRESS", app),
]
missing = [key for key, values in required_external if needs_value(values.get(key, ""))]
print("Production env files prepared with generated secrets:")
print(" - .env.production (permissions 600)")
print(" - .env.supabase-runtime (permissions 600)")
print(" - .secrets/n8n_encryption_key (mounted only into n8n)")
print(" - Supabase anon/service_role JWTs signed with the generated JWT_SECRET")
if missing:
    print("\nStill required from the real providers (not generated):")
    for key in missing:
        print(" - " + key)
    print("\nThe deploy gate will remain closed until these values are supplied.")
else:
    print("\nAll listed third-party credential fields are present; run the deploy config gate next.")
PY

