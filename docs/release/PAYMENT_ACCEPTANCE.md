# PAYMENT_ACCEPTANCE — YooKassa (Z-v21)

**Актуализация:** 2026-12-05 · Метод: код, CI, PostgreSQL 17 business scenario, Playwright Chromium + Mobile Chrome. Реальных денежных операций нет.

## 1. Вердикт

**Код и интеграционные контракты: PASS. Живой sandbox-цикл: BLOCKED. Production live payment: BLOCKED.** Для sandbox требуются тестовые `YOOKASSA_SHOP_ID`/`YOOKASSA_SECRET_KEY` и зарегистрированный webhook URL; для боевого запуска — отдельные live credentials и production webhook. Секреты в репозиторий или чат не передавать. Production checkout остаётся fail-closed и не создаёт заказ без настроенного провайдера.

## 2. Что проверено фактически (без провайдера)

| Инвариант ТЗ §9 | Реализация | Проверка |
|---|---|---|
| Сумма платежа = сумме заказа | webhook сверяет копейки: wire ↔ payments.amount ↔ orders.total; mismatch → `skipped:"amount_mismatch"` | unit: `route.test.ts`, `route.http.test.ts` |
| Заказ не становится оплаченным от клиентского redirect | `/checkout/success` только читает статус; единственные писатели paid-статусов: webhook (→`escrow`) и cron escrow-release (→`released`) | grep-аудит писателей + `lifecycle.ts` (CONFIRMED требует `payment_confirmed_or_cash`) |
| Только серверно-подтверждённый платёж | PAY-1: перед применением — re-fetch платежа из API YooKassa, сверка статуса+суммы; сбой API → 500 fail-closed | `verifyEventWithProvider()` route.ts L79–151 + тесты |
| Повторный webhook без двойных эффектов | финально-статусный гейт идемпотентности + CAS `update … .neq("payment_status","escrow")` | `route.test.ts` (succeeded→idempotent), E2E `payment-webhook-idempotency.spec.ts` 12 сценариев |
| Повторный refund без двойного возврата | RPC `apply_yookassa_refund` (0039): `ON CONFLICT (refund_id) DO NOTHING`, атомарное накопление `refund_amount`, flip в `refunded` при полноте; EXECUTE только service_role | миграция 0039 + webhook-тесты |
| Неуспешный платёж / отмена | payment.canceled → orders.status=CANCELLED + history + ledger `payment_canceled` | тесты |
| Неизвестный payment id | 404 (YooKassa повторит доставку); событие без id → 400 | `route.http.test.ts` |
| Изоляция пользователей | маппинг строго по `yookassa_payment_id`; legacy `metadata.orderId` fallback отключён в production | `route.http.test.ts` |
| Верификация подлинности уведомлений | IP-allowlist провайдера (IPv4+IPv6 CIDR) + re-fetch с провайдера (YooKassa не имеет подписи — двухслойная схема) | `verifyWebhook()` L297–443 |
| Prod fail-closed | без кредов: создание платежа 503, webhook 500; `mock_*` ids запрещены в prod | `payment-prod-guard.test.ts` |
| Частичный возврат | поддержан: `refundPayment(amount)` + детерминированный ключ `uezd_konditer:refund:{refundId}`; резерв `reserve_refund` до вызова провайдера | `/api/payment/refund` L327–453 |

Подтверждение бизнес-кода на integration HEAD `9024816cb49181de0c91d11204a293faf6cc87e8` (2026-12-05); результаты прогонов: [PG17 business](https://github.com/uezdtort-tech/conditera/actions/runs/47542213580), [CI](https://github.com/uezdtort-tech/conditera/actions/runs/47542252360), [browser E2E](https://github.com/uezdtort-tech/conditera/actions/runs/47542252541). основной CI PASS (Vitest, build Next.js, Docker images); PG17 business scenario PASS (`P0.5 verify: 201 passed, 0 failed`); Playwright Chromium — 176 passed, 0 skipped; Playwright Mobile Chrome — 176 passed, 0 skipped. В обоих браузерах прошёл `order-production-handoff.spec.ts`: покупатель оплачивает тестовым событием, кондитер выполняет производственные этапы, курьер забирает и доставляет заказ через UI. Также проверены checkout UI, webhook idempotency, запись orders/payments и приватное Storage для финального фото. `E2E_PAYMENT_STUB_ENABLED=true` использовался только в изолированном loopback E2E; это не sandbox YooKassa и не реальная оплата.

## 3. Полный жизненный цикл (реализован)

```
checkout → POST /v3/payments (capture:true, Idempotence-Key uezd_konditer:create:{orderId})
         → redirect на hosted-страницу YooKassa
webhook payment.succeeded → re-fetch сверка → payments.status=succeeded, orders.payment_status=escrow
         → ledger payment_succeeded → entitlement (рецепты) → Telegram/Email/n8n (fail-safe)
cron escrow-release → payment_status=released (после выполнения заказа)
refund: запрошен (requested) → админ исполняет → reserve_refund → POST /v3/refunds
        → webhook refund.succeeded → apply_yookassa_refund (dedup) → payments/orders=refunded
        → revoke entitlement → ledger refund_confirmed
```

## 4. Legacy Edge Function — закрыт публичный маршрут

Повторная проверка текущей ветки `integration/conditera-mainline-20261126` (2026-12-05): `supabase/functions/yookassa-webhook/index.ts` больше не содержит старого обработчика платежей. Он возвращает HTTP 410 с указанием использовать `/api/payment/webhook`; в `supabase/config.toml` для `yookassa-webhook` установлено `verify_jwt = true`. Поэтому старое предупреждение о публичном `verify_jwt=false`, прямой записи `CONFIRMED` и обходе проверки сумм/идемпотентности **устарело и снято**. Единственная поддерживаемая точка приёма YooKassa — Next.js `/api/payment/webhook`.

## 5. План sandbox-приёмки (после получения credentials владельцем)

1. Заполнить `YOOKASSA_SHOP_ID`/`YOOKASSA_SECRET_KEY` тестового магазина в staging env.
2. Зарегистрировать webhook `https://<staging>/api/payment/webhook` в кабинете.
3. Прогнать ТЗ §9 п.1–18: создание→оплата тестовой картой→webhook→escrow; повторный webhook; отмена; полный/частичный refund; повторный refund; несоответствие суммы (искусственно); неизвестный id.
4. Зафиксировать evidence в этот документ (даты, ID транзакций sandbox, результаты).

Статус после шагов 1–4 может быть повышен до PASS.
