#!/usr/bin/env bash
# ============================================================
# env-check.sh — Проверка готовности .env к запуску
# ============================================================
# Использование:
#   bash scripts/env-check.sh           # проверка .env.local (dev)
#   bash scripts/env-check.sh production # проверка .env.production
#   bash scripts/env-check.sh prod       # alias
#   bash scripts/env-check.sh production mail  # + advisory-проверка mailu.env (профиль mail/full)
#
# Что проверяет:
#   1. Существование файла .env.local / .env.production
#   2. Все REQUIRED-переменные заполнены (не пустые, не начинаются с stub_)
#   3. Формат: warnings для опциональных, errors для обязательных
#   4. Специфичные проверки: формат DATABASE_URL, длина JWT_SECRET и т.д.
# ============================================================

set -euo pipefail

MODE="${1:-dev}"
if [ "$MODE" = "prod" ] || [ "$MODE" = "production" ]; then
  ENV_FILE=".env.production"
  MODE_LABEL="production"
else
  ENV_FILE=".env.local"
  MODE_LABEL="development"
fi

# DEV-16: опциональный второй аргумент — профиль compose (mail | full).
# Проверка mailu.env выполняется ТОЛЬКО при явном запросе mail-профиля и только
# как advisory (warning, не error) — дефолтный профиль от файла не зависит.
PROFILE="${2:-}"

# Цвета
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
BOLD='\033[1m'
NC='\033[0m'

# Счётчики
ERRORS=0
WARNINGS=0

log()  { echo -e "  ${GREEN}✓${NC} $1"; }
warn() { echo -e "  ${YELLOW}⚠${NC}  $1"; WARNINGS=$((WARNINGS + 1)); }
err()  { echo -e "  ${RED}✗${NC} $1"; ERRORS=$((ERRORS + 1)); }
info() { echo -e "  ${BLUE}ℹ${NC} $1"; }

# Парсинг .env файла
declare -A ENV_VALUES
parse_env() {
  if [ ! -f "$1" ]; then
    return 1
  fi
  while IFS='=' read -r key value; do
    [[ "$key" =~ ^[[:space:]]*# ]] && continue
    [[ -z "$key" ]] && continue
    value=$(echo "$value" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    ENV_VALUES["$key"]="$value"
  done < "$1"
}

# Получить значение env-переменной из распарсенного файла
get_env() {
  echo "${ENV_VALUES[$1]:-}"
}

# Проверка что значение не пустое и не stub
is_filled() {
  local val="$1"
  if [ -z "$val" ] || [ "$val" = "" ]; then
    return 1
  fi
  if [[ "$val" == stub_* ]]; then
    return 1
  fi
  if [[ "$val" == *CHANGE_ME* ]]; then
    return 1
  fi
  local normalized="${val,,}"
  if [[ "$normalized" =~ ^(stub[-_]|fallback-|dev[-_]|placeholder|example|dummy|test[-_]) ]]; then
    return 1
  fi
  return 0
}

# Проверка обязательной переменной
check_required() {
  local var_name="$1"
  local description="$2"
  local val
  val=$(get_env "$var_name")
  if is_filled "$val"; then
    log "$var_name  ($description)"
  else
    err "$var_name  — НЕ заполнено  ($description)"
  fi
}

# Проверка опциональной переменной (warning, не error)
check_optional() {
  local var_name="$1"
  local description="$2"
  local val
  val=$(get_env "$var_name")
  if is_filled "$val"; then
    log "$var_name  ($description)"
  else
    warn "$var_name  — пусто (опционально, $description)"
  fi
}

check_secret_value() {
  local name="$1"
  local value="$2"
  local minimum="${3:-32}"
  local normalized="${value,,}"
  if [ -z "$value" ] || [[ "$value" == *'${'* ]] || [[ "$normalized" =~ ^(change_me|stub[-_]|fallback-|dev[-_]|placeholder|example|dummy|test[-_]) ]]; then
    err "$name отсутствует или содержит заглушку (значение скрыто)"
  elif [ "${#value}" -lt "$minimum" ]; then
    err "$name короче $minimum символов (значение скрыто)"
  fi
}

validate_database_url() {
  local name="$1"
  local value="$2"
  local expected_user="$3"
  local expected_password_ref="$4"
  if [[ ! "$value" =~ ^postgres(ql)?://([^:/@]+):([^@]+)@[^/]+/([^?]+)(\?.*)?$ ]]; then
    err "$name должен иметь формат postgresql://user:password@host/conditera"
    return
  fi
  local user="${BASH_REMATCH[2]}"
  local password="${BASH_REMATCH[3]}"
  local database="${BASH_REMATCH[4]}"
  if [ "$user" != "$expected_user" ]; then
    err "$name должен использовать роль $expected_user (фактически: $user)"
  fi
  if [ "$database" != "conditera" ]; then
    err "$name должен подключаться к базе conditera"
  fi
  if [ "$password" != "$expected_password_ref" ]; then
    check_secret_value "$name password" "$password" 32
  fi
}

# ====== START ======
echo ""
echo -e "${BOLD}═══════════════════════════════════════════════════════════${NC}"
echo -e "${BOLD}  Environment check: $MODE_LABEL${NC}"
echo -e "${BOLD}  File: $ENV_FILE${NC}"
echo -e "${BOLD}═══════════════════════════════════════════════════════════${NC}"
echo ""

if [ ! -f "$ENV_FILE" ]; then
  err "Файл $ENV_FILE не найден!"
  echo ""
  echo -e "  Создайте его:"
  echo -e "    ${BOLD}bash scripts/setup-env.sh $MODE${NC}"
  echo ""
  exit 1
fi

parse_env "$ENV_FILE"
info "Файл $ENV_FILE содержит ${#ENV_VALUES[@]} переменных"
echo ""

# ===== Database & Supabase =====
echo -e "${BOLD}[DATABASE]${NC}"
check_required "DATABASE_URL" "URL подключения приложения к PostgreSQL"
check_required "DIRECT_DATABASE_URL" "прямой URL того же PG17 для backup/restore"
check_required "BACKUP_DATABASE_URL" "URL отдельной read-only роли conditera_backup"
check_required "BACKUP_DATABASE_PASSWORD" "пароль отдельной роли conditera_backup"
check_required "NEXT_PUBLIC_SUPABASE_URL" "URL Kong/Supabase (клиент)"
check_required "NEXT_PUBLIC_SUPABASE_ANON_KEY" "Anon key (клиент, RLS)"
check_required "SUPABASE_SERVICE_ROLE_KEY" "Service role key (server-only, обход RLS)"
if [ "$MODE_LABEL" = "production" ]; then
  check_required "POSTGRES_PASSWORD" "пароль PostgreSQL superuser для self-hosted PG17"
  check_required "APP_DATABASE_PASSWORD" "пароль ограниченной роли приложения conditera_app"
  check_required "SUPABASE_INTERNAL_URL" "внутренний URL единого Supabase runtime"
  check_required "SUPABASE_SECRET_KEY_BASE" "секрет Supabase runtime"
  check_required "PG_META_CRYPTO_KEY" "ключ шифрования Supabase pg-meta"
  check_required "REALTIME_DB_ENC_KEY" "16-символьный ключ шифрования Realtime"
  check_required "REALTIME_DB_ENC_KEY_GCM" "32-символьный ключ Realtime AES-GCM"
  check_required "IP_HASH_SALT" "секретная соль для хэширования IP антифродом"
  check_required "BACKUP_S3_ENDPOINT" "HTTPS endpoint внешнего S3-compatible хранилища"
  check_required "BACKUP_S3_BUCKET" "bucket внешних резервных копий"
  check_required "BACKUP_S3_ACCESS_KEY_ID" "ключ доступа к внешнему S3"
  check_required "BACKUP_S3_SECRET_ACCESS_KEY" "секретный ключ внешнего S3"
  check_required "BACKUP_AGE_RECIPIENT" "публичный age recipient для клиентского шифрования backup"
  check_required "BACKUP_RESTORE_DATABASE_URL" "отдельный PostgreSQL 17 shadow-кластер для проверки восстановления"
  check_required "BACKUP_DATABASE_PASSWORD" "пароль ограниченной роли резервного копирования conditera_backup"
fi
echo ""

# Специфичная проверка: DATABASE_URL не должен быть file: (prisma.config.ts бросит)
DB_URL=$(get_env "DATABASE_URL")
if [[ "$DB_URL" == file:* ]]; then
  err "DATABASE_URL начинается с 'file:' — prisma.config.ts отклонит. Замените на postgresql://"
fi

if [ "$MODE_LABEL" = "production" ]; then
  DB_URL=$(get_env "DATABASE_URL")
  DIRECT_DB_URL=$(get_env "DIRECT_DATABASE_URL")
  if [[ "$DB_URL" != *"@supabase-runtime:5432/conditera"* ]]; then
    err "DATABASE_URL должен подключаться к единому supabase-runtime:5432/conditera"
  fi
  if [[ "$DIRECT_DB_URL" != *"@127.0.0.1:55432/conditera"* ]]; then
    err "DIRECT_DATABASE_URL должен использовать loopback-only PG17 port 55432 для host-side backup verification"
  fi
  REALTIME_KEY=$(get_env "REALTIME_DB_ENC_KEY")
  REALTIME_GCM_KEY=$(get_env "REALTIME_DB_ENC_KEY_GCM")
  APP_DB_PASS=$(get_env "APP_DATABASE_PASSWORD")
  POSTGRES_PASS=$(get_env "POSTGRES_PASSWORD")
  SECRET_KEY_BASE=$(get_env "SUPABASE_SECRET_KEY_BASE")
  META_CRYPTO_KEY=$(get_env "PG_META_CRYPTO_KEY")
  if [ ${#REALTIME_KEY} -ne 16 ]; then err "REALTIME_DB_ENC_KEY должен содержать ровно 16 символов"; fi
  if [ ${#REALTIME_GCM_KEY} -ne 32 ]; then err "REALTIME_DB_ENC_KEY_GCM должен содержать ровно 32 символа"; fi
  if [ ${#APP_DB_PASS} -lt 32 ]; then err "APP_DATABASE_PASSWORD должен содержать не менее 32 символов"; fi
  if [ ${#POSTGRES_PASS} -lt 32 ]; then err "POSTGRES_PASSWORD должен содержать не менее 32 символов"; fi
  if [ ${#SECRET_KEY_BASE} -lt 32 ]; then err "SUPABASE_SECRET_KEY_BASE должен содержать не менее 32 символов"; fi
  if [ ${#META_CRYPTO_KEY} -lt 32 ]; then err "PG_META_CRYPTO_KEY должен содержать не менее 32 символов"; fi
fi

if [ "$MODE_LABEL" = "production" ]; then
  S3_ENDPOINT=$(get_env "BACKUP_S3_ENDPOINT")
  AGE_RECIPIENT=$(get_env "BACKUP_AGE_RECIPIENT")
  if [[ ! "$S3_ENDPOINT" =~ ^https://[^[:space:]]+$ ]]; then
    err "BACKUP_S3_ENDPOINT должен быть корректным HTTPS URL внешнего S3"
  fi
  if [[ ! "$AGE_RECIPIENT" =~ ^age1[0-9a-z]+$ ]]; then
    err "BACKUP_AGE_RECIPIENT должен быть корректным age public recipient"
  fi
  if ! command -v age >/dev/null 2>&1; then
    err "Для client-side backup encryption установите age на production Docker host"
  fi
  if ! command -v aws >/dev/null 2>&1; then
    err "Для off-host backup upload установите AWS CLI на production Docker host"
  fi
  RESTORE_DB_URL=$(get_env "BACKUP_RESTORE_DATABASE_URL")
  if [[ -n "$DB_URL" && "$RESTORE_DB_URL" == "$DB_URL" ]]; then
    err "BACKUP_RESTORE_DATABASE_URL не может указывать на production DATABASE_URL"
  fi
  SOURCE_HOST=$(printf '%s' "$DIRECT_DB_URL" | sed -E 's#^[^:]+://[^@]*@([^:/?]+).*#\1#')
  RESTORE_HOST=$(printf '%s' "$RESTORE_DB_URL" | sed -E 's#^[^:]+://[^@]*@([^:/?]+).*#\1#')
  if [[ -n "$SOURCE_HOST" && "$SOURCE_HOST" == "$RESTORE_HOST" ]]; then
    err "BACKUP_RESTORE_DATABASE_URL должен указывать на отдельный PostgreSQL cluster, не на тот же host"
  fi
fi

if [ "$MODE_LABEL" = "production" ]; then
  BACKUP_LOCAL_ONLY=$(get_env "BACKUP_ALLOW_LOCAL_ONLY")
  if [[ "$BACKUP_LOCAL_ONLY" != "false" ]]; then
    err "BACKUP_ALLOW_LOCAL_ONLY должен быть false: production backup обязан выгружаться во внешнее S3"
  fi
  BACKUP_DB_URL=$(get_env "BACKUP_DATABASE_URL")
  if [[ "$BACKUP_DB_URL" != *"@127.0.0.1:55432/conditera"* ]]; then
    err "BACKUP_DATABASE_URL должен использовать read-only backup role через loopback-only PG17 port 55432"
  fi
  check_secret_value "APP_DATABASE_PASSWORD" "$(get_env "APP_DATABASE_PASSWORD")" 32
  check_secret_value "BACKUP_DATABASE_PASSWORD" "$(get_env "BACKUP_DATABASE_PASSWORD")" 32
  check_secret_value "POSTGRES_PASSWORD" "$(get_env "POSTGRES_PASSWORD")" 32
  validate_database_url "DATABASE_URL" "$DB_URL" "conditera_app" "$(get_env "APP_DATABASE_PASSWORD")"
  validate_database_url "DIRECT_DATABASE_URL" "$DIRECT_DB_URL" "supabase_admin" "$(get_env "POSTGRES_PASSWORD")"
  validate_database_url "BACKUP_DATABASE_URL" "$BACKUP_DB_URL" "conditera_backup" "$(get_env "BACKUP_DATABASE_PASSWORD")"
fi
echo ""

# ===== Auth / Security =====
echo -e "${BOLD}[AUTH / SECURITY]${NC}"
check_required "JWT_SECRET" "секрет подписи GoTrue JWT (совпадает с GOTRUE_JWT_SECRET, мин. 32 символа)"
check_required "TFA_ENCRYPTION_KEY" "ключ шифрования 2FA backup codes"
check_required "CRON_SECRET" "секрет для cron-задач"
JWT=$(get_env "JWT_SECRET")
if [ ${#JWT} -lt 32 ] && [ ${#JWT} -gt 0 ]; then
  warn "JWT_SECRET короче 32 символов — рекомендуется openssl rand -hex 32"
fi
echo ""

# ===== Yandex Metrika =====
echo -e "${BOLD}[YANDEX METRIKA — аналитика]${NC}"
check_required "NEXT_PUBLIC_YANDEX_METRIKA_ID" "ID счётчика Метрики (проект Уездный кондитер: 111432662)"
check_optional "YANDEX_METRIKA_OAUTH_TOKEN" "токен для server-side tracking (офлайн-конверсии)"
check_optional "YANDEX_GEOCODER_API_KEY" "API-ключ Геокодера (определение координат)"
echo ""

# ===== DaData =====
echo -e "${BOLD}[DADATA — адреса и реквизиты РФ]${NC}"
check_optional "DADATA_API_KEY" "серверный API-ключ DaData: подсказки адресов и поиск ИП/ООО по ИНН"
check_optional "DADATA_SECRET_KEY" "секретный ключ DaData (только для платных Cleaner/standardization методов)"
DADATA_TOKEN=$(get_env "DADATA_API_KEY")
if [ -n "$DADATA_TOKEN" ] && [ "${#DADATA_TOKEN}" -lt 16 ]; then
  err "DADATA_API_KEY слишком короткий — проверьте API-ключ в личном кабинете DaData"
fi
echo ""

# ===== OAuth =====
echo -e "${BOLD}[OAUTH — вход через соцсети]${NC}"
check_optional "YANDEX_CLIENT_ID" "Yandex OAuth — кнопка «Войти через Яндекс»"
check_optional "YANDEX_OAUTH_REDIRECT" "Yandex OAuth — redirect URI"
check_optional "GOOGLE_CLIENT_ID" "Google OAuth — кнопка «Войти через Google»"
check_optional "GOOGLE_OAUTH_REDIRECT" "Google OAuth — redirect URI"
check_optional "VK_CLIENT_ID" "VK OAuth — кнопка «Войти через VK»"
check_optional "VK_OAUTH_REDIRECT" "VK OAuth — redirect URI"
if [ "$MODE_LABEL" = "production" ]; then
  check_required "YANDEX_CLIENT_ID" "Yandex ID OAuth client"
  check_required "YANDEX_OAUTH_REDIRECT" "Yandex OAuth callback URL"
  check_required "GOOGLE_CLIENT_ID" "Google OAuth client"
  check_required "GOOGLE_CLIENT_SECRET" "Google OAuth client secret"
  check_required "GOOGLE_OAUTH_REDIRECT" "Google OAuth callback URL"
  check_required "VK_CLIENT_ID" "VK ID OAuth client"
  check_required "VK_OAUTH_REDIRECT" "VK ID OAuth callback URL"
  [[ "$(get_env "YANDEX_OAUTH_REDIRECT")" == "https://conditera.ru/api/auth/oauth/yandex/callback" ]] || err "YANDEX_OAUTH_REDIRECT должен совпадать с production callback URL"
  [[ "$(get_env "GOOGLE_OAUTH_REDIRECT")" == "https://conditera.ru/api/auth/oauth/google/callback" ]] || err "GOOGLE_OAUTH_REDIRECT должен совпадать с production callback URL"
  [[ "$(get_env "VK_OAUTH_REDIRECT")" == "https://conditera.ru/api/auth/oauth/vk/callback" ]] || err "VK_OAUTH_REDIRECT должен совпадать с production callback URL"
fi
echo ""

# ===== Telegram =====
echo -e "${BOLD}[TELEGRAM]${NC}"
check_optional "TELEGRAM_BOT_TOKEN" "токен Telegram-бота"
check_optional "TELEGRAM_CHANNEL_ID" "ID канала для уведомлений"
check_optional "TELEGRAM_OAUTH_REDIRECT" "redirect для Telegram Login"
echo ""

# ===== Платёжный контур =====
echo -e "${BOLD}[PAYMENT MODE]${NC}"
PAYMENT_MODE_VALUE=$(get_env "PAYMENT_MODE")
if [ "$MODE_LABEL" = "production" ]; then
  if [ "$PAYMENT_MODE_VALUE" = "STUB" ]; then
    warn "PAYMENT_MODE=STUB: сайт и заказы доступны; все платежи остаются pending, реальные списания выключены"
  elif [ "$PAYMENT_MODE_VALUE" = "YOOKASSA" ]; then
    check_required "YOOKASSA_SHOP_ID" "production Shop ID от YooKassa"
    check_required "YOOKASSA_SECRET_KEY" "production Secret Key от YooKassa"
    YOOKASSA_SECRET=$(get_env "YOOKASSA_SECRET_KEY")
    if [[ "$YOOKASSA_SECRET" != live_* ]]; then
      err "YOOKASSA_SECRET_KEY должен быть production live_ ключом"
    fi
  else
    err "PAYMENT_MODE должен быть явно STUB или YOOKASSA"
  fi
else
  if [ -z "$PAYMENT_MODE_VALUE" ]; then
    warn "PAYMENT_MODE не задан; приложение использует безопасный режим разработки"
  elif [ "$PAYMENT_MODE_VALUE" != "STUB" ] && [ "$PAYMENT_MODE_VALUE" != "YOOKASSA" ]; then
    err "PAYMENT_MODE должен быть STUB или YOOKASSA"
  fi
fi
echo ""

# ===== SMTP =====
echo -e "${BOLD}[SMTP — почта]${NC}"
check_required "SMTP_HOST" "SMTP-сервер"
check_required "SMTP_FROM" "адрес отправителя"
if [ "$MODE_LABEL" = "production" ]; then
  check_required "SMTP_PORT" "порт SMTP"
  check_required "SMTP_SECURE" "true для 465, false для 587"
  check_required "SMTP_USER" "SMTP authentication user"
  check_required "SMTP_PASSWORD" "SMTP authentication password"
  check_required "SMTP_TLS_REJECT_UNAUTHORIZED" "SMTP TLS certificate verification"
  SMTP_TLS_VERIFY=$(get_env "SMTP_TLS_REJECT_UNAUTHORIZED")
  if [[ "$SMTP_TLS_VERIFY" != "true" ]]; then
    err "SMTP_TLS_REJECT_UNAUTHORIZED должен быть true в production"
  fi
fi
echo ""

# ===== Supabase Storage =====
echo -e "${BOLD}[SUPABASE STORAGE]${NC}"
check_optional "SUPABASE_STORAGE_HOSTNAME" "кастомный домен CDN (если self-hosted prod)"
check_required "STORAGE_BUCKET_AVATARS" "имя бакета для аватаров"
check_required "STORAGE_BUCKET_PORTFOLIO" "имя бакета для портфолио"
echo ""

# ===== MAIL PROFILE (DEV-16) — только при явном запросе профиля mail/full =====
if [ "$PROFILE" = "mail" ] || [ "$PROFILE" = "full" ]; then
  echo -e "${BOLD}[MAIL PROFILE: $PROFILE]${NC}"
  if [ -f "mailu.env" ]; then
    log "mailu.env найден (env_file сервиса mailu; значения не проверяются и не печатаются)"
    if ! grep -Eq '^SECRET_KEY=[0-9a-fA-F]{64}[[:space:]]*$' mailu.env; then
      warn "mailu.env: SECRET_KEY отсутствует или не 64-hex — сгенерируйте: openssl rand -hex 32 (advisory)"
    fi
  else
    warn "mailu.env ОТСУТСТВУЕТ — 'docker compose --profile $PROFILE up -d' упадёт на env_file (env file mailu.env not found)."
    warn "Дефолтный профиль это НЕ ломает: сервис mailu под профилями [mail, full] (docker-compose.yml). Шаблон: mailu.env.template"
  fi
  echo ""
fi

# ===== ИТОГ =====
echo -e "${BOLD}═══════════════════════════════════════════════════════════${NC}"
if [ $ERRORS -gt 0 ]; then
  echo -e "  ${RED}${BOLD}ОШИБОК: $ERRORS${NC}  ${YELLOW}Предупреждений: $WARNINGS${NC}"
  echo ""
  echo -e "  ${RED}Запуск невозможен без исправления ошибок.${NC}"
  echo ""
  echo "  Чтобы заполнить недостающие:"
  echo -e "    ${BOLD}bash scripts/setup-env.sh $MODE${NC}"
  echo ""
  exit 1
else
  if [ $WARNINGS -gt 0 ]; then
    echo -e "  ${GREEN}${BOLD}Ошибок нет.${NC}  ${YELLOW}Предупреждений: $WARNINGS${NC}"
    echo ""
    echo "  Предупреждения — это опциональные функции (OAuth, YooKassa, Telegram)."
    echo "  Запуск возможен, но соответствующие функции будут отключены."
  else
    echo -e "  ${GREEN}${BOLD}Все обязательные переменные заполнены.${NC}"
    echo ""
    echo "  Готово к запуску!"
  fi
  echo ""
  echo -e "  Следующий шаг:"
  if [ "$MODE_LABEL" = "production" ]; then
    echo -e "    ${BOLD}bash scripts/deploy.sh${NC}"
  else
    echo -e "    ${BOLD}npm run dev:local${NC}"
  fi
  echo ""
  echo -e "${BOLD}═══════════════════════════════════════════════════════════${NC}"
  exit 0
fi
