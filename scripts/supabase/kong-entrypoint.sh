#!/bin/sh
set -eu

TEMPLATE="${KONG_DECLARATIVE_CONFIG:-/var/lib/kong/kong.yml}"
RENDERED="${KONG_RENDERED_CONFIG_PATH:-/tmp/conditera-kong-rendered.yml}"
ANON_KEY_VALUE="${SUPABASE_ANON_KEY:-}"
SERVICE_KEY_VALUE="${SUPABASE_SERVICE_KEY:-}"

fail() {
  echo "conditera-kong-entrypoint: $*" >&2
  exit 1
}

[ -r "$TEMPLATE" ] || fail "declarative template is not readable: $TEMPLATE"
[ -n "$ANON_KEY_VALUE" ] || fail "SUPABASE_ANON_KEY is required"
[ -n "$SERVICE_KEY_VALUE" ] || fail "SUPABASE_SERVICE_KEY is required"

is_placeholder_key() {
  case "$1" in
    CHANGE_ME*|change_me*|stub[-_]*|fallback-*|dev-*|dev_*|placeholder*|example*|dummy*|test[-_]*)
      return 0
      ;;
  esac
  return 1
}
if is_placeholder_key "$ANON_KEY_VALUE" || is_placeholder_key "$SERVICE_KEY_VALUE"; then
  fail "placeholder/test API keys are forbidden in the Kong runtime"
fi

# Kong API keys are JWT/base64url strings. Restrict characters so sed replacement
# cannot reinterpret a key as a replacement expression.
case "$ANON_KEY_VALUE" in
  *[!A-Za-z0-9._-]*) fail "SUPABASE_ANON_KEY contains unsupported characters" ;;
esac
case "$SERVICE_KEY_VALUE" in
  *[!A-Za-z0-9._-]*) fail "SUPABASE_SERVICE_KEY contains unsupported characters" ;;
esac
JWT_SECRET_VALUE="${JWT_SECRET:-}"
[ -n "$JWT_SECRET_VALUE" ] || fail "JWT_SECRET is required to validate Supabase API keys"
command -v openssl >/dev/null 2>&1 || fail "openssl is required to validate Supabase API keys"
command -v base64 >/dev/null 2>&1 || fail "base64 is required to validate Supabase API keys"

decode_base64url() {
  encoded=$(printf '%s' "$1" | tr '_-' '/+')
  encoded_length=$(printf '%s' "$encoded" | wc -c | tr -d ' ')
  case $((encoded_length % 4)) in
    2) encoded="$encoded==" ;;
    3) encoded="$encoded=" ;;
  esac
  printf '%s' "$encoded" | base64 -d 2>/dev/null
}

validate_signed_role_key() {
  token="$1"
  expected_role="$2"
  old_ifs="$IFS"
  IFS=.
  set -- $token
  IFS="$old_ifs"
  [ "$#" -eq 3 ] || return 1
  header=$(decode_base64url "$1") || return 1
  payload=$(decode_base64url "$2") || return 1
  printf '%s' "$header" | grep -Eq '"alg"[[:space:]]*:[[:space:]]*"HS256"' || return 1
  printf '%s' "$payload" | grep -Eq '"role"[[:space:]]*:[[:space:]]*"'$expected_role'"' || return 1
  expected_signature=$(printf '%s.%s' "$1" "$2" | openssl dgst -sha256 -mac HMAC -macopt "key:$JWT_SECRET_VALUE" -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')
  [ "$expected_signature" = "$3" ]
}

validate_signed_role_key "$ANON_KEY_VALUE" "anon" || fail "SUPABASE_ANON_KEY is not a valid HS256 anon JWT signed by JWT_SECRET"
validate_signed_role_key "$SERVICE_KEY_VALUE" "service_role" || fail "SUPABASE_SERVICE_KEY is not a valid HS256 service_role JWT signed by JWT_SECRET"

umask 077
sed \
  -e "s|\${SUPABASE_ANON_KEY}|$ANON_KEY_VALUE|g" \
  -e "s|\${SUPABASE_SERVICE_KEY}|$SERVICE_KEY_VALUE|g" \
  "$TEMPLATE" > "$RENDERED"

if grep -Fq '${SUPABASE_ANON_KEY}' "$RENDERED" || grep -Fq '${SUPABASE_SERVICE_KEY}' "$RENDERED"; then
  rm -f "$RENDERED"
  fail "unresolved API-key placeholders remain in rendered Kong config"
fi

chmod 600 "$RENDERED"
export KONG_DECLARATIVE_CONFIG="$RENDERED"

if [ "${KONG_RENDER_ONLY:-false}" = "true" ]; then
  echo "$RENDERED"
  exit 0
fi

exec /docker-entrypoint.sh kong docker-start
