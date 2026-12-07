# Сверка runtime-схемы для прямого заказа

Дата сверки: 2026-12-08. Целевая БД: Conditera, PostgreSQL 17.6. Изменения кода находятся в `feat/direct-party-settlement`; эта заметка не является разрешением на применение DDL.

## 1. Подтверждённое состояние БД

### `public.orders`

Фактически присутствуют 35 колонок. В частности: `status`, `payment_status`, `metadata`, `delivery_date`, `delivery_time_window`, `tariff_snapshot`, `commission_rate_snapshot`.

Отсутствуют: `payment_method`, `promo_code`, `promo_discount`, `legal_status_snapshot`, `delivery_time`.

Решение для нового прямого checkout: метод расчёта, снимок промокода и правовой снимок хранятся в `orders.metadata`. Не добавлять финансовые поля только ради старого кода. `payment_status` остаётся отдельным legacy-полем и новый прямой расчёт не переводит его в `succeeded`, `escrow` или `released`.

### `public.order_items`

Фактически присутствуют: `id`, `order_id`, `product_id`, `product_title`, `product_image`, `unit_price`, `quantity`, `selected_attributes`, `total`, `created_at`.

Отсутствует `price_version_id`. Версия цены уже сохраняется в `orders.metadata.pricing.items`; checkout больше не передаёт несуществующую колонку в INSERT.

### `public.products` и производственные данные

В live-схеме `products` отсутствуют `fillings`, `recipe_id`, `production_time_hours`. Таблица `recipes` есть, но `recipe_ingredients` отсутствует.

Также отсутствуют таблицы, необходимые движку приёмки и жизненному циклу: `confectioner_capacity`, `capacity_reservations`, `purchase_drafts`, `purchase_draft_items`, `order_production`, `order_production_checklist`, `order_media`, `domain_events`. `order_status_history` и `inventory_items` присутствуют.

### Миграционная история

В истории основной БД нет версий `0040`, `0043`, `0053`, `0054`, `0060`, `0083`. Это подтверждено чтением истории Supabase, а не выводом из имён файлов.

- `0043_additive_schema_alignment.sql` добавляет `products.fillings`.
- `0053_ops_center.sql` создаёт `domain_events`, `ops_tasks`, `purchase_drafts`, `purchase_draft_items`, `recipe_ingredients`.
- `0054_order_lifecycle_capacity.sql` создаёт конфигурацию мощности, резервы, `order_production`, чеклист и `order_media`, а также добавляет `purchase_drafts.expected_eta`.
- `0060_p11_hardening_integrity.sql` создаёт уникальный индекс checkout-idempotency.

Применять старое окно `0039→0060` целиком нельзя: оно затрагивает независимые подсистемы. Версии `0053` и `0054` также нельзя переносить без переработки политик доступа: в исходных SQL политикам на `domain_events`, `ops_tasks`, `purchase_drafts`, `purchase_draft_items`, `recipe_ingredients`, `capacity_reservations`, `order_production`, `order_production_checklist` и `order_media` задано широкое `USING (true)` для `authenticated`. Перед включением нужны политики с проверкой владельца заказа/кондитера и отдельным доступом администратора; рецептурные нормы и внутренние события не должны становиться общедоступными всем авторизованным пользователям.

## 2. Изменения кода на feature-ветке

- Checkout сохраняет `payment_method`, промоснимок и правовой снимок в `metadata`, а не в отсутствующие колонки.
- `order_items` INSERT ограничен реальными колонками; версия цены остаётся в снимке `metadata.pricing`.
- Повторные checkout с одинаковым `Idempotency-Key` сериализуются PostgreSQL session advisory lock. Это закрывает гонку до появления отсутствующего уникального индекса.
- Перед созданием товарного заказа checkout проверяет наличие полного производственного контракта и возвращает `503 ORDER_SCHEMA_NOT_READY` со списком отсутствующих объектов. Проверка выполняется до INSERT.
- Lifecycle и API прямого расчёта читают метод из `orders.metadata`.
- Старый YooKassa create endpoint и webhook не обрабатывают прямые заказы; webhook отсекается до восстановления/создания локальной payment-записи.
- API деталей заказа больше не подгружает `payments(*)` для нового прямого сценария.
- `GET /api/orders` снова отдаёт список заказов: ошибочный ранний ответ `409 CHECKOUT_REQUIRED` удалён из GET; выборка и позиции приведены к реальным колонкам. Старый `POST /api/orders` полностью оставлен только как `409 CHECKOUT_REQUIRED`, без legacy cash bypass.
- API отмены прямого заказа не вызывает платёжного провайдера и не инициирует платформенный возврат.
- Исполнение возвратов через `POST /api/payment/refund` отключено; GET оставлен для чтения исторических записей.
- Legacy YooKassa checkout и webhook выключены по умолчанию флагами `ENABLE_LEGACY_YOOKASSA_CHECKOUT` и `ENABLE_LEGACY_YOOKASSA_WEBHOOK`; direct-заказы дополнительно блокируются независимо от флагов.
- Запросы выплат кондитера и write-переходы админской очереди выплат отключены; админский GET оставлен только для чтения истории.
- Acceptance query больше не обращается к отсутствующей `orders.delivery_time`; использует существующее поле окна доставки.

## 3. Что блокирует реальный заказ сейчас

В текущей live-БД товарный checkout должен завершаться `503 ORDER_SCHEMA_NOT_READY`. Это намеренный fail-closed: без привязки товара к рецепту, структурированных ингредиентов, мощности кондитера и производственных таблиц нельзя обещать изготовление и запускать производство.

Таблица `order_settlement_events` и её append-only защита уже существуют; новых записей в ней нет. В `orders` сейчас нет заказов, в `order_items` нет позиций. Никакие заказы или финансовые данные не переписывались.

## 4. Следующий безопасный шаг

Подготовить одну новую timestamped additive migration для минимального order-runtime контракта на основе проверенных зависимостей, но с исправленными RLS-политиками. Не запускать старое окно `0039→0060`, не отключать и не удалять legacy-финансовые объекты в этой миграции. Перед применением отдельно проверить DDL и получить отдельное разрешение на изменение основной БД.
