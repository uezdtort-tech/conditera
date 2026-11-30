# Auth contract — текущая архитектура main

Обновлено: 2026-11-30. Этот документ заменяет историческое описание dual-auth.

## Источник истины

**Supabase GoTrue — единственный issuer access/refresh tokens.** Приложение не выпускает собственные access JWT или refresh JWT. `JWT_SECRET` — общий HS256 signing secret GoTrue, PostgREST и server-side verifier; в production он должен совпадать с `GOTRUE_JWT_SECRET` runtime.

- Browser/SSR session: Supabase SSR cookie `sb-conditera-auth-token` (включая chunked cookies).
- API identity: `getUserFromRequest()` проверяет подпись и срок GoTrue JWT, claim `sub`, роль `authenticated`, `session_id` и активную запись реестра.
- Новые регистрации создаются через GoTrue Admin API. SQL fallback в `auth.users` запрещён.
- Старые `profiles.password_hash` поддерживаются только как одноразовый переход: успешная проверка старого bcrypt-хэша переносит пароль в GoTrue и очищает legacy hash. Новые пароли в `profiles.password_hash` не записываются.

## Реестр устройств и сессий

Таблицы `public.user_sessions` и `public.user_security_events` — серверный реестр доверенных сессий.

- Для одного аккаунта разрешена одна активная сессия устройства.
- Новое устройство блокируется, пока прежняя сессия активна; IP определяется только через доверенные proxy headers.
- Если для существующей активной сессии отсутствуют IP/User-Agent, политика работает fail-closed.
- При отказе регистрации новой сессии соответствующая временная GoTrue-сессия отзывается, прежняя активная сессия не отзывается.
- Logout отзывает registry row и текущую GoTrue-сессию.
- Refresh проходит через GoTrue и проверяет, что session UUID всё ещё активен.
- Миграция `0127_require_registered_session_for_supabase_data.sql` добавляет restrictive RLS guard на RLS-enabled таблицы; клиентские PostgREST запросы без активного `session_id` не проходят.

## Серверные маршруты

| Сценарий | Маршрут |
|---|---|
| Email/phone + password | `POST /api/auth/login` |
| Регистрация | `POST /api/auth/register` |
| Refresh | `POST /api/auth/refresh` |
| Logout | `POST /api/auth/logout` |
| Текущая сессия | `GET /api/auth/session` |
| TOTP/backup code | `POST /api/auth/2fa/login-verify` |
| OAuth start/callback | `/api/auth/oauth/[provider]` и `/api/auth/oauth/[provider]/callback` |
| Magic link | `POST /api/auth/magic-link` |
| Password recovery | `POST /api/auth/password/reset`, callback `/auth/callback`, затем `POST /api/auth/password/update` |
| Смена email | `/api/profile/email`, подтверждение через `/auth/callback` |
| Смена пароля | `/api/profile/password` |

OAuth challenge для второго фактора передаётся через HttpOnly-cookie; временный токен не помещается в URL.

## Клиентские правила

- Все sign-in/sign-up/magic-link/reset/update/logout мутации проходят через серверные API routes.
- Supabase Browser Client используется для PostgREST/Storage/Realtime с GoTrue cookie; не вызывать прямой `signInWithPassword`, `signUp` или `signOut` в обход серверных маршрутов.
- Chat Socket.IO принимает только GoTrue JWT с `sub`, `session_id` и `role=authenticated`; затем сверяет пользователя через `/api/auth/session`.
- Machine-to-machine: отдельные секреты (`CRON_SECRET`, N8N, Telegram, YooKassa, Bridge/Bot); не подменять ими пользовательскую сессию.

## Production prerequisites

- `JWT_SECRET` совпадает с `GOTRUE_JWT_SECRET` и PostgREST JWT secret.
- `IP_HASH_SALT` обязателен для production anti-fraud.
- PostgreSQL target — PG17, logical DB `conditera`.
- Production Compose target — `docker-compose.yml` + `docker-compose.supabase.yml` + `docker-compose.supabase-single-container.yml`; legacy DB/Supabase services должны оставаться выключенными.
- Single-container runtime image/overlay и все изменения auth ещё требуют production build, live browser acceptance и deployment. Коммиты в `main` сами по себе не подтверждают развёртывание.

## Историческая совместимость

`profiles.password_hash`, `cd_session` и собственные JWT относятся к прежнему переходному дизайну. Не возвращать их как параллельный источник авторизации. `JWT_REFRESH_SECRET` больше не нужен.
