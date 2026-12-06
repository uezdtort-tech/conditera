import { expect, test } from "@playwright/test";

const BASE_URL = (process.env.E2E_BASE_URL || process.env.E2E_APP_URL || "http://localhost:3000").replace(/\/$/, "");
const DEMO_PASSWORD = "Demo123!";
const ORDER_CONFECTIONER_EMAIL = process.env.E2E_ORDER_CONFECTIONER_EMAIL;
if (!ORDER_CONFECTIONER_EMAIL) {
  throw new Error("E2E_ORDER_CONFECTIONER_EMAIL is required; shared demo confectioner accounts are forbidden in parallel E2E.");
}
const READY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

test.describe("Полный заказ: оплата → производство → передача", () => {
  test("покупатель оплачивает заказ, кондитер производит, курьер забирает и доставляет через UI", async ({ page, browser }, testInfo) => {
    test.setTimeout(120_000);

    const suffix = Date.now().toString();
    const baseHost = new URL(BASE_URL).hostname;
    if (!["127.0.0.1", "localhost", "::1"].includes(baseHost)) {
      throw new Error("Этот E2E-сценарий разрешён только против локального тестового сервера.");
    }
    // Anti-fraud хранит попытки в PostgreSQL между тестами. Покупатель и кондитер
    // получают разные уникальные test IP, чтобы не делить production rate-limit
    // bucket с соседними E2E/PG17 сценариями. Production-лимиты не ослабляются.
    const testIp = `10.251.${(Number(suffix.slice(-6, -3)) % 254) + 1}.${(Number(suffix.slice(-3)) % 254) + 1}`;
    const confectionerIp = `10.250.${(Number(suffix.slice(-6, -3)) % 254) + 1}.${(Number(suffix.slice(-3)) % 254) + 1}`;
    await page.setExtraHTTPHeaders({ "x-real-ip": testIp });
    const customerName = `Покупатель E2E ${suffix.slice(-6)}`;
    const email = `e2e-order-${suffix}@example.test`;
    const phone = `+7999${suffix.slice(-7).padStart(7, "0")}`;
    const password = DEMO_PASSWORD;

    // Покупатель регистрируется исключительно через форму сайта.
    await page.goto(`${BASE_URL}/login`);
    await page.getByRole("tab", { name: "Регистрация" }).click();
    await page.getByLabel("Имя / ФИО *").fill(customerName);
    await page.getByLabel("Телефон *").fill(phone);
    await page.getByLabel("Email *").fill(email);
    await page.getByLabel("Пароль *").fill(password);
    await page.getByRole("button", { name: "Покупать торты" }).click();
    await page.locator("#consent-pd").check();
    await page.locator("#consent-terms").check();
    await page.locator("#consent-offer").check();
    await page.getByRole("button", { name: "Зарегистрироваться", exact: true }).click();
    await page.waitForURL(/\/dashboard/, { timeout: 20_000 });

    // Выбор опубликованного тестового торта и оформление курьерской доставки через UI.
    await page.goto(`${BASE_URL}/catalog`);
    const productCard = page
      .getByRole("link")
      .filter({ hasText: "E2E демо-торт (тестовый товар)" })
      .first();
    await expect(productCard).toBeVisible({ timeout: 20_000 });
    await productCard.getByRole("button", { name: "Добавить в корзину" }).click();

    await page.goto(`${BASE_URL}/checkout`);
    await page.getByRole("button", { name: /Доставка/ }).click();
    await page.getByLabel("Адрес доставки *").fill("Москва, Тестовая улица, 15, кв. 8");
    const pickupDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await page.getByLabel("Дата получения").fill(pickupDate);
    await page.getByLabel("Имя получателя *").fill(customerName);
    await page.getByLabel("Телефон получателя *").fill(phone);
    await page.getByLabel("Город *").fill("Москва");
    await page.getByRole("button", { name: "Продолжить" }).click();
    await expect(page.getByRole("heading", { name: "Подтверждение заказа" })).toBeVisible();
    const checkoutResponsePromise = page.waitForResponse((response) =>
      response.url().endsWith("/api/checkout") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Оплатить" }).click();
    const checkoutResponse = await checkoutResponsePromise;
    expect(checkoutResponse.status(), "Checkout API must create the order").toBe(200);
    const checkoutPayload = await checkoutResponse.json();
    const createdOrderId = checkoutPayload.orderId as string;
    expect(createdOrderId, "Checkout response must return the created order id").toBeTruthy();

    // Провайдер оплаты — внешний участник сценария. В CI используется только
    // loopback-ограниченный mock provider; его callback должен пройти тот же
    // webhook-контракт и сверку суммы, что и YooKassa, прежде чем кондитер
    // получит право принять заказ. Без payment.succeeded заказ остаётся unpaid
    // и lifecycle намеренно скрывает/блокирует подтверждение.
    const orderDetailsResponse = await page.evaluate(async (orderId) => {
      const token = sessionStorage.getItem("cd_access_token");
      const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
        credentials: "include",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      const responseText = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(responseText);
      } catch {
        body = { raw: responseText.slice(0, 500) };
      }
      return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        body,
      };
    }, createdOrderId);
    expect(orderDetailsResponse.contentType).toContain("application/json");
    expect(
      orderDetailsResponse.status,
      `Created order must be readable by its buyer: ${JSON.stringify(orderDetailsResponse.body)}`,
    ).toBe(200);
    const orderDetailsPayload = orderDetailsResponse.body as {
      order?: {
        payment?: Array<{ id?: string; yookassa_payment_id?: string; status?: string; amount?: number }>;
        payment_status?: string;
      };
    };
    const orderPayment = (orderDetailsPayload.order?.payment ?? []).find(
      (payment: { yookassa_payment_id?: string; amount?: number; status?: string }) =>
        typeof payment.yookassa_payment_id === "string" &&
        payment.yookassa_payment_id.startsWith("mock_"),
    );
    expect(orderPayment, "Loopback E2E payment must have a persisted mock provider id").toBeTruthy();
    const paymentWebhookResponse = await page.request.post(`${BASE_URL}/api/payment/webhook`, {
      data: {
        event: "payment.succeeded",
        object: {
          id: orderPayment.yookassa_payment_id,
          status: "succeeded",
          amount: { value: Number(orderPayment.amount).toFixed(2), currency: "RUB" },
          metadata: { orderId: createdOrderId },
        },
      },
    });
    const paymentWebhookText = await paymentWebhookResponse.text();
    let paymentWebhookPayload: Record<string, unknown> = {};
    try {
      paymentWebhookPayload = JSON.parse(paymentWebhookText) as Record<string, unknown>;
    } catch {
      paymentWebhookPayload = { raw: paymentWebhookText.slice(0, 500) };
    }
    expect(
      paymentWebhookResponse.status(),
      `Mock provider callback must settle payment before production starts: ${JSON.stringify(paymentWebhookPayload)}`,
    ).toBe(200);
    const settledOrderResponse = await page.evaluate(async (orderId) => {
      const token = sessionStorage.getItem("cd_access_token");
      const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
        credentials: "include",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      const responseText = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(responseText);
      } catch {
        body = { raw: responseText.slice(0, 500) };
      }
      return { status: response.status, body };
    }, createdOrderId);
    expect(
      settledOrderResponse.status,
      `Settled order must remain readable: ${JSON.stringify(settledOrderResponse.body)}`,
    ).toBe(200);
    const settledOrderPayload = settledOrderResponse.body as { order?: { payment_status?: string } };
    expect(settledOrderPayload.order?.payment_status).toBe("escrow");
    await expect(page.getByText(/Платёж создан в демо-режиме/)).toBeVisible();

    // Второй пользователь — назначенный кондитер. Все дальнейшие действия также выполняются в браузере.
    const isMobile = testInfo.project.name === "mobile-chrome";
    const confectionerContext = await browser.newContext({
      userAgent: "Playwright-E2E/1.0 (+https://conditera.ru)",
      extraHTTPHeaders: { "x-real-ip": confectionerIp },
      viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      isMobile,
      hasTouch: isMobile,
      deviceScaleFactor: isMobile ? 2 : 1,
    });
    const confectionerPage = await confectionerContext.newPage();

    try {
      await confectionerPage.goto(`${BASE_URL}/login`);
      await confectionerPage.getByLabel("Email").fill(ORDER_CONFECTIONER_EMAIL);
      await confectionerPage.getByLabel("Пароль").fill(DEMO_PASSWORD);
      const confectionerLoginPromise = confectionerPage.waitForResponse((response) =>
        response.url().endsWith("/api/auth/login") && response.request().method() === "POST",
      );
      await confectionerPage.getByRole("button", { name: "Войти", exact: true }).click();
      const confectionerLogin = await confectionerLoginPromise;
      const confectionerLoginPayload = await confectionerLogin.json().catch(() => ({}));
      expect(
        confectionerLogin.status(),
        `Confectioner login rejected: ${JSON.stringify(confectionerLoginPayload)}`,
      ).toBe(200);
      await confectionerPage.waitForURL(/\/dashboard/, { timeout: 20_000 });
      // Проверяем серверную роль отдельно от URL: переход на /dashboard сам по себе
      // не доказывает, что браузер восстановил кабинет кондитера.
      const authenticatedSession = await confectionerPage.evaluate(async () => {
        const response = await fetch("/api/auth/session", { credentials: "include", cache: "no-store" });
        const payload = await response.json().catch(() => ({}));
        return { status: response.status, roles: payload?.user?.roles ?? [], userId: payload?.user?.id ?? null };
      });
      expect(
        authenticatedSession.status,
        `Confectioner session unavailable: ${JSON.stringify(authenticatedSession)}`,
      ).toBe(200);
      expect(
        authenticatedSession.roles,
        `Seeded order account lacks CONFECTIONER role: ${JSON.stringify(authenticatedSession)}`,
      ).toContain("CONFECTIONER");
      await confectionerPage.goto(`${BASE_URL}/dashboard`);
      await expect(confectionerPage.getByText("E2E Кондитер заказа", { exact: true })).toBeVisible({ timeout: 20_000 });
      // Диагностика именно второго браузерного контекста: стандартный
      // Playwright error-context снимает fixture page (покупателя), поэтому
      // без этого вложения причина отсутствующей вкладки кондитера невидима.
      const ordersTab = confectionerPage.getByRole("button", { name: /Заказы/ });
      try {
        await ordersTab.click({ timeout: 20_000 });
      } catch (error) {
        const diagnostics = await confectionerPage.evaluate(async () => {
          const state = (window as any).useAppStore?.getState?.();
          let session: unknown = null;
          try {
            const response = await fetch("/api/auth/session", { credentials: "include" });
            const payload = await response.json();
            session = {
              status: response.status,
              roles: payload?.user?.roles ?? null,
              sessionMode: payload?.sessionMode ?? null,
            };
          } catch (sessionError) {
            session = { error: String(sessionError) };
          }
          return {
            url: location.href,
            title: document.title,
            bodyText: document.body.innerText.slice(0, 12000),
            appState: state ? {
              userPresent: Boolean(state.user),
              roles: state.user?.roles ?? null,
              activeRole: state.activeRole ?? null,
              view: state.nav?.view ?? null,
              authModalOpen: state.authModalOpen ?? null,
            } : null,
            session,
          };
        });
        await testInfo.attach("confectioner-dashboard-diagnostics", {
          body: Buffer.from(JSON.stringify(diagnostics, null, 2)),
          contentType: "application/json",
        });
        await testInfo.attach("confectioner-dashboard-screenshot", {
          body: await confectionerPage.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
        throw error;
      }

      const orderCard = confectionerPage.locator(
        `[data-testid="confectioner-order-card"][data-order-id="${createdOrderId}"]`,
      );
      await expect(orderCard).toBeVisible({ timeout: 20_000 });
      await expect(orderCard).toContainText("E2E демо-торт (тестовый товар)");
      const orderId = await orderCard.getAttribute("data-order-id");
      expect(orderId).toBeTruthy();

      // PENDING → CONFIRMED.
      await orderCard.getByTestId("order-action-confirm").click();
      await expect(orderCard.getByTestId("open-order-workspace")).toBeVisible({ timeout: 15_000 });
      await orderCard.getByTestId("open-order-workspace").click();

      const workspace = confectionerPage.getByTestId("order-workspace-dialog");
      await expect(workspace).toBeVisible({ timeout: 15_000 });
      const productionTab = workspace.getByRole("tab", { name: "Производство", exact: true });
      await expect(productionTab).toBeVisible({ timeout: 10_000 });
      await productionTab.click();

      // CONFIRMED → IN_PRODUCTION.
      const startProduction = workspace.getByTestId("order-action-production-start");
      await expect(startProduction).toBeEnabled({ timeout: 15_000 });
      const productionStartResponse = confectionerPage.waitForResponse((response) =>
        response.url().endsWith(`/api/orders/${createdOrderId}/production/start`) &&
        response.request().method() === "POST",
      );
      await startProduction.click();
      const productionStart = await productionStartResponse;
      const productionStartPayload = await productionStart.json().catch(() => ({}));
      expect(
        productionStart.status(),
        `Production start failed: ${JSON.stringify(productionStartPayload)}`,
      ).toBe(200);

      // После ответа сервера ждём обновления lifecycle-запроса и появления
      // созданных этапов. Click сам по себе не означает, что асинхронная
      // мутация и повторная загрузка checklist уже завершились.
      const checklistPlaceholder = workspace.getByText(
        "Чеклист ещё не сформирован — он появится после начала производства",
        { exact: true },
      );
      await expect(checklistPlaceholder).toBeHidden({ timeout: 15_000 });

      // Каждый производственный этап отмечается в интерфейсе, а не обходится API-вызовом.
      const uncheckedStages = workspace.locator('button[aria-label^="Отметить выполненным:"]');
      await expect.poll(() => uncheckedStages.count(), { timeout: 15_000 }).toBeGreaterThan(0);
      const stageCount = await uncheckedStages.count();
      for (let index = 0; index < stageCount; index += 1) {
        await uncheckedStages.first().click();
        await expect(uncheckedStages).toHaveCount(stageCount - index - 1, { timeout: 10_000 });
      }

      const completeStages = workspace.getByTestId("order-action-production-complete");
      await expect(completeStages).toBeEnabled({ timeout: 15_000 });
      await completeStages.click();

      // Обязательное оригинальное фото готового торта загружается в приватное хранилище через UI.
      const readyPhoto = workspace.getByTestId("ready-photo-input");
      await expect(readyPhoto).toBeVisible({ timeout: 15_000 });
      await readyPhoto.setInputFiles({
        name: "e2e-ready-cake.png",
        mimeType: "image/png",
        buffer: READY_PNG,
      });
      await expect(confectionerPage.getByText("Фото готового заказа сохранено")).toBeVisible({ timeout: 15_000 });

      // IN_PRODUCTION → READY → IN_DELIVERY (передача курьеру).
      const markReady = workspace.getByTestId("order-action-ready");
      await expect(markReady).toBeEnabled({ timeout: 15_000 });
      await markReady.click();

      const handoff = workspace.getByTestId("order-action-handoff");
      await expect(handoff).toBeEnabled({ timeout: 15_000 });
      const handoffResponsePromise = confectionerPage.waitForResponse((response) =>
        response.url().endsWith(`/api/orders/${orderId}/handoff`) &&
        response.request().method() === "POST",
      );
      await handoff.click();
      const handoffResponse = await handoffResponsePromise;
      expect(handoffResponse.ok()).toBeTruthy();
      const handoffPayload = await handoffResponse.json();
      expect(JSON.stringify(handoffPayload)).toMatch(/IN_DELIVERY/);

      // Отдельный браузер курьера: назначение, забор и подтверждение доставки
      // проходят через его кабинет, а не через прямые вызовы API для мутаций.
      const courierEmail = process.env.E2E_COURIER_EMAIL;
      if (!courierEmail) throw new Error("E2E_COURIER_EMAIL is required for courier UI flow");
      const courierContext = await browser.newContext({
        userAgent: "Playwright-Courier-E2E/1.0",
        extraHTTPHeaders: { "x-real-ip": "10.250.250.251" },
        viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
        isMobile,
        hasTouch: isMobile,
        deviceScaleFactor: isMobile ? 2 : 1,
      });
      const courierPage = await courierContext.newPage();
      try {
        await courierPage.goto(`${BASE_URL}/login`);
        await courierPage.getByLabel("Email").fill(courierEmail);
        await courierPage.getByLabel("Пароль").fill(DEMO_PASSWORD);
        const courierLoginPromise = courierPage.waitForResponse((response) =>
          response.url().endsWith("/api/auth/login") && response.request().method() === "POST",
        );
        await courierPage.getByRole("button", { name: "Войти", exact: true }).click();
        const courierLogin = await courierLoginPromise;
        const courierLoginPayload = await courierLogin.json().catch(() => ({}));
        expect(courierLogin.status(), `Courier login rejected: ${JSON.stringify(courierLoginPayload)}`).toBe(200);
        await courierPage.waitForURL(/\/dashboard(?:\/|$)/, { timeout: 20_000 });
        const courierSession = await courierPage.evaluate(async () => {
          const response = await fetch("/api/auth/session", { credentials: "include", cache: "no-store" });
          const payload = await response.json().catch(() => ({}));
          return { status: response.status, roles: payload?.user?.roles ?? [] };
        });
        expect(courierSession.status).toBe(200);
        expect(courierSession.roles).toContain("COURIER");

        const assignment = await courierPage.evaluate(async (orderId) => {
          const csrf = await fetch("/api/csrf-token", { credentials: "include" }).then((response) => response.json());
          const token = sessionStorage.getItem("cd_access_token");
          const response = await fetch("/api/courier/assign", {
            method: "POST",
            credentials: "include",
            headers: {
              "Content-Type": "application/json",
              "x-csrf-token": csrf.token,
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ orderId }),
          });
          return { status: response.status, body: await response.json().catch(() => ({})) };
        }, createdOrderId);
        expect(assignment.status, `Courier assignment failed: ${JSON.stringify(assignment.body)}`).toBe(200);

        await courierPage.goto(`${BASE_URL}/dashboard`);
        await courierPage.getByRole("button", { name: /Активные/ }).click();
        const pickupButton = courierPage.getByRole("button", { name: "Забрать заказ", exact: true });
        await expect(pickupButton).toBeVisible({ timeout: 20_000 });
        const pickupResponsePromise = courierPage.waitForResponse((response) =>
          response.url().includes(`/api/courier/deliveries/`) &&
          response.request().method() === "PATCH",
        );
        await pickupButton.click();
        const pickupResponse = await pickupResponsePromise;
        expect(pickupResponse.status()).toBe(200);
        const deliverButton = courierPage.getByRole("button", { name: "Подтвердить доставку", exact: true });
        await expect(deliverButton).toBeVisible({ timeout: 20_000 });
        const deliverResponsePromise = courierPage.waitForResponse((response) =>
          response.url().endsWith(`/api/orders/${createdOrderId}`) &&
          response.request().method() === "PATCH",
        );
        await deliverButton.click();
        const deliverResponse = await deliverResponsePromise;
        expect(deliverResponse.status()).toBe(200);
      } finally {
        await courierContext.close().catch(() => undefined);
      }

      // Покупатель видит доставленный заказ в своём кабинете.
      await page.goto(`${BASE_URL}/dashboard`);
      await page.getByRole("button", { name: "Мои заказы" }).click();
      await expect(page.getByText(/Доставлен|Получен/).first()).toBeVisible({ timeout: 20_000 });

      const logout = confectionerPage.getByRole("button", { name: /Выйти/ }).first();
      if (await logout.count()) await logout.click().catch(() => undefined);
    } finally {
      await confectionerContext.close().catch(() => undefined);
    }
  });
});