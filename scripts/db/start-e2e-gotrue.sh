#!/usr/bin/env bash
set -Eeuo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${JWT_SECRET:?JWT_SECRET is required}"

# Match the known-good PG17 business-scenario runtime: libpq's
# search_path parameter and the auth schema as GoTrue's database namespace.
# Avoid the legacy options= URL form, which made the isolated E2E GoTrue
# runtime diverge from the full PG17 integration environment.
GOTRUE_DATABASE_URL="$DATABASE_URL"
if [[ "$GOTRUE_DATABASE_URL" == *\?* ]]; then
  GOTRUE_DATABASE_URL+="&"
else
  GOTRUE_DATABASE_URL+="?"
fi
GOTRUE_DATABASE_URL+="search_path=auth"

CONTAINER_NAME="conditera-e2e-gotrue"
docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true

docker run --detach \
  --name "$CONTAINER_NAME" \
  --network host \
  --restart=no \
  --env API_EXTERNAL_URL=http://127.0.0.1:9999 \
  --env GOTRUE_API_HOST=0.0.0.0 \
  --env GOTRUE_API_PORT=9999 \
  --env GOTRUE_DB_DRIVER=postgres \
  --env "GOTRUE_DB_DATABASE_URL=$GOTRUE_DATABASE_URL" \
  --env "GOTRUE_JWT_SECRET=$JWT_SECRET" \
  --env GOTRUE_JWT_EXP=3600 \
  --env GOTRUE_JWT_AUD=authenticated \
  --env GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated \
  --env GOTRUE_SITE_URL=http://127.0.0.1:3000 \
  --env GOTRUE_URI_ALLOW_LIST=http://127.0.0.1:3000/** \
  --env GOTRUE_EXTERNAL_EMAIL_ENABLED=true \
  --env GOTRUE_ENABLE_SIGNUP=true \
  --env GOTRUE_ENABLE_EMAIL_SIGNUP=true \
  --env GOTRUE_ENABLE_EMAIL_AUTOCONFIRM=true \
  --env GOTRUE_ENABLE_SMS_SIGNUP=false \
  --env GOTRUE_EXTERNAL_PHONE_ENABLED=false \
  --env GOTRUE_JWT_ADMIN_GROUPS=service_role,admin \
  --env GOTRUE_SMTP_ADMIN_EMAIL=noreply@conditera.test \
  --env GOTRUE_DISABLE_SIGNUP=false \
  --env GOTRUE_LOG_LEVEL=info \
  supabase/gotrue:v2.199.0 >/dev/null

for attempt in $(seq 1 60); do
  if curl --silent --fail --max-time 2 http://127.0.0.1:9999/health >/dev/null; then
    echo "GoTrue is healthy on 127.0.0.1:9999"
    exit 0
  fi
  status="$(docker inspect --format '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || true)"
  if [ "$status" = "exited" ]; then
    docker logs "$CONTAINER_NAME"
    exit 1
  fi
  sleep 2
done

docker logs "$CONTAINER_NAME"
echo "GoTrue did not become healthy within 120 seconds" >&2
exit 1
