/**
 * P1.1 §2 — ЗАПРЕТ dev-stub в production.
 *
 * Критерий ТЗ: «production + stub configuration → FAIL» — в production
 * невозможна «видимость успешной оплаты» через dev-механизм:
 *   - createPayment при незарегистрированном шлюзе в production возвращает
 *     ошибку (mock отключён), а вне production — mock допустим;
 *   - stub-ключи test_shop/test_secret (дефолты) не считаются настроенными;
 *   - mock_* идентификаторы в production отклоняются webhook-контуром
 *     (fail-closed защищён на уровне lib — см. pay4).
 *
 * YooKassa-ключи читаются на уровне модуля — в тесте они НЕ заданы, т.е.
 * модуль загружается ровно в «stub-конфигурации» (test_shop/test_secret).
 */
import { describe, it, expect, vi, afterEach } from "vitest";

import { isYookassaConfigured, createPayment, isLocalE2EPaymentStubEnabled } from "@/lib/yookassa";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("P1.1 payment guard: production + stub configuration", () => {
  it("stub-ключи test_shop/test_secret не считаются настроенными", () => {
    expect(isYookassaConfigured()).toBe(false);
  });

  it("production + stub-конфигурация → создание платежа ЗАПРЕЩЕНО (FAIL, mock отключён)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    // CI E2E задаёт локальный payment stub глобально. Этот тест проверяет
    // именно production без специального локального E2E-разрешения.
    vi.stubEnv("E2E_PAYMENT_STUB_ENABLED", "false");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://conditera.ru");
    const result = await createPayment({
      amount: 3700,
      description: "Заказ DEMO-1048",
      orderId: "test-order-id",
      returnUrl: "https://example.com/checkout/success",
    });
    // Ключевой инвариант: НЕТ фиктивного «успешного» платежа
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.payment).toBeUndefined();
    // В ответе не мог появиться mock-идентификатор
    expect(JSON.stringify(result)).not.toContain("mock_");
  });

  it("production + PAYMENT_MODE=STUB выключает провайдера даже при наличии live-ключей", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYMENT_MODE", "STUB");
    vi.stubEnv("YOOKASSA_SHOP_ID", "real-shop-1");
    vi.stubEnv("YOOKASSA_SECRET_KEY", "live_test_fixture_not_a_real_secret");
    vi.stubEnv("E2E_PAYMENT_STUB_ENABLED", "false");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://conditera.ru");
    vi.resetModules();
    const mod = await import("@/lib/yookassa");
    expect(mod.isPaymentStubModeEnabled()).toBe(true);
    expect(mod.isYookassaConfigured()).toBe(false);
    const result = await mod.createPayment({
      amount: 3700,
      description: "Заказ в режиме обновления",
      orderId: "pending-order",
      returnUrl: "https://conditera.ru/checkout/success",
    });
    expect(result.success).toBe(false);
    expect(result.payment).toBeUndefined();
  });

  it("development + stub-конфигурация → mock-платёж ДОПУСТИМ (stub только вне production)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3000");
    const result = await createPayment({
      amount: 3700,
      description: "Заказ DEMO-1048",
      orderId: "test-order-id",
      returnUrl: "http://localhost:3000/checkout/success",
    });
    expect(result.success).toBe(true);
    expect(result.payment?.id).toMatch(/^mock_/);
    expect(result.payment?.confirmation?.confirmation_url).toBeTruthy();
  });

  it("локальный E2E mock разрешён только с флагом и loopback URL", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_PAYMENT_STUB_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3000");
    expect(isLocalE2EPaymentStubEnabled()).toBe(true);

    const localResult = await createPayment({
      amount: 3700,
      description: "E2E локальный заказ",
      orderId: "e2e-local-order",
      returnUrl: "http://localhost:3000/checkout/success",
    });
    expect(localResult.success).toBe(true);
    expect(localResult.payment?.id).toMatch(/^mock_/);

    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://conditera.ru");
    expect(isLocalE2EPaymentStubEnabled()).toBe(false);
    const productionResult = await createPayment({
      amount: 3700,
      description: "Production order",
      orderId: "production-order",
      returnUrl: "https://conditera.ru/checkout/success",
    });
    expect(productionResult.success).toBe(false);
  });

  it("production + настроенный шлюз → реальный запрос к провайдеру (не mock)", async () => {
    // Ключи читаются на import — перезагружаем модуль с настроенными env
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYMENT_MODE", "YOOKASSA");
    vi.stubEnv("YOOKASSA_SHOP_ID", "real-shop-1");
    vi.stubEnv("YOOKASSA_SECRET_KEY", "live_test_fixture_not_a_real_secret");
    vi.resetModules();
    const mod = await import("@/lib/yookassa");
    expect(mod.isYookassaConfigured()).toBe(true);

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "pay_real_1", status: "pending" }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await mod.createPayment({
      amount: 3700,
      description: "Заказ",
      orderId: "test-order-id",
      returnUrl: "https://example.com/success",
    });
    expect(result.success).toBe(true);
    expect(result.payment?.id).toBe("pay_real_1");
    // Реальный вызов провайдера, детерминированный Idempotence-Key от заказа
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["Idempotence-Key"]).toBe("uezd_konditer:create:test-order-id");
  });

  it("повторная оплата после отмены — новое поколение Idempotence-Key (P1.1)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYMENT_MODE", "YOOKASSA");
    vi.stubEnv("YOOKASSA_SHOP_ID", "real-shop-1");
    vi.stubEnv("YOOKASSA_SECRET_KEY", "live_test_fixture_not_a_real_secret");
    vi.resetModules();
    const mod = await import("@/lib/yookassa");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "pay_gen2", status: "pending" }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    await mod.createPayment({
      amount: 3700,
      description: "Заказ",
      orderId: "order-x",
      returnUrl: "https://example.com/success",
      idempotenceKeySuffix: ":2",
    });
    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    // Ретрай той же попытки идемпотентен, новая попытка — новый ключ
    expect(headers["Idempotence-Key"]).toBe("uezd_konditer:create:order-x:2");
  });
});
