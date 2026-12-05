import { expect, test, request as playwrightRequest, type APIRequestContext } from "@playwright/test";

const APP = process.env.E2E_APP_URL || "http://localhost:3000";
const DEMO_PASSWORD = "Demo123!";
const INQUIRY_CUSTOMER_EMAIL = process.env.E2E_INQUIRY_CUSTOMER_EMAIL!;
const INQUIRY_CONFECTIONER_EMAIL = process.env.E2E_INQUIRY_CONFECTIONER_EMAIL!;
const INQUIRY_CONFECTIONER_ID = process.env.E2E_INQUIRY_CONFECTIONER_ID!;
const TEST_DEVICE_HEADERS = { "x-real-ip": "10.250.250.252", "user-agent": "Playwright-E2E/1.0 (+https://conditera.ru)" };

test.describe("Создание проекта торта и переговоров", () => {
  const sessionTokens: string[] = [];
  let csrfToken = "";
  let confectionerContext: APIRequestContext | null = null;
  let confectionerToken = "";
  let confectionerCsrfToken = "";

  test.afterEach(async ({ request }) => {
    // Тест использует общие demo-аккаунты; обязательно освобождаем их сессии,
    // чтобы параллельные E2E-тесты не блокировали друг друга политикой устройств.
    for (const token of sessionTokens.splice(0)) {
      await request.post(APP + "/api/auth/logout", {
        headers: {
          Authorization: "Bearer " + token,
          ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
        },
      }).catch(() => {});
    }
    if (confectionerContext && confectionerToken) {
      await confectionerContext.post(APP + "/api/auth/logout", {
        headers: {
          Authorization: "Bearer " + confectionerToken,
          ...(confectionerCsrfToken ? { "x-csrf-token": confectionerCsrfToken } : {}),
        },
      }).catch(() => {});
    }
    await confectionerContext?.dispose();
    confectionerContext = null;
    confectionerToken = "";
    confectionerCsrfToken = "";
    csrfToken = "";
  });

  test("проект сохраняется, цена переводится в копейки, одобренный кондитер получает запрос", async ({ request }) => {
    const csrfResponse = await request.get(APP + "/api/csrf-token");
    expect(csrfResponse.ok()).toBeTruthy();
    const csrfBody = await csrfResponse.json() as { token: string };
    csrfToken = csrfBody.token;
    const csrfHeaders = { ...TEST_DEVICE_HEADERS, "x-csrf-token": csrfToken };

    const customerLogin = await request.post(APP + "/api/auth/login", {
      data: { email: INQUIRY_CUSTOMER_EMAIL, password: DEMO_PASSWORD },
      headers: csrfHeaders,
    });
    expect(customerLogin.ok(), await customerLogin.text()).toBeTruthy();
    const customerBody = await customerLogin.json();
    const customerId = customerBody.user?.id || customerBody.id;
    expect(customerId).toBeTruthy();
    if (customerBody.accessToken) sessionTokens.push(customerBody.accessToken);

    // Для кондитера создаём отдельный cookie jar: один APIRequestContext не должен
    // перезаписывать cookie покупателя и провоцировать повторный вход с нового устройства.
    confectionerContext = await playwrightRequest.newContext();
    const confectionerCsrfResponse = await confectionerContext.get(APP + "/api/csrf-token");
    expect(confectionerCsrfResponse.ok()).toBeTruthy();
    const confectionerCsrf = await confectionerCsrfResponse.json() as { token: string };
    confectionerCsrfToken = confectionerCsrf.token;
    const confectionerLogin = await confectionerContext.post(APP + "/api/auth/login", {
      data: { email: INQUIRY_CONFECTIONER_EMAIL, password: DEMO_PASSWORD },
      headers: { ...TEST_DEVICE_HEADERS, "x-csrf-token": confectionerCsrf.token },
    });
    expect(confectionerLogin.ok(), await confectionerLogin.text()).toBeTruthy();
    const confectionerBody = await confectionerLogin.json();
    expect(confectionerBody.user?.id || confectionerBody.id).toBeTruthy();
    confectionerToken = confectionerBody.accessToken as string;

    const customerSubmitToken = customerBody.accessToken as string;
    const deliveryDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const response = await request.post(APP + "/api/inquiries", {
      headers: {
        Authorization: "Bearer " + customerSubmitToken,
        "x-csrf-token": csrfBody.token,
      },
      data: {
        project: {
          productType: "cake",
          eventType: "birthday",
          base: "vanilla",
          filling: "strawberry",
          coating: "cream",
          decorations: ["berries"],
          dietary: [],
          servings: 12,
          quantity: 1,
          city: "Москва",
          deliveryDate,
          deliveryType: "pickup",
          address: "",
          inscription: "С днём рождения!",
          comment: "E2E-проверка создания проекта",
        },
        confectionerIds: [INQUIRY_CONFECTIONER_ID],
        estimatedPriceRubles: 7500,
        estimatedDeliveryCostRubles: 0,
        requestDiscount: false,
        discountPercent: 0,
        discountComment: "",
      },
    });

    expect(response.status(), await response.text()).toBe(201);
    const result = await response.json();
    expect(result.success).toBe(true);
    expect(result.inquiryId).toBeTruthy();
    expect(result.draftId).toBeTruthy();
    expect(result.negotiationsCount).toBe(1);
    expect(result.negotiations).toHaveLength(1);

    const own = await request.get(APP + "/api/inquiries", {
      headers: { Authorization: "Bearer " + customerSubmitToken },
    });
    expect(own.ok(), await own.text()).toBeTruthy();
    const ownBody = await own.json();
    const inquiry = ownBody.inquiries.find((item: { id: string }) => item.id === result.inquiryId);
    expect(inquiry).toBeTruthy();
    expect(inquiry.product_type).toBe("cake");
    expect(inquiry.estimated_price).toBe(750000);
    expect(inquiry.project_spec.price.productKopecks).toBe(750000);

    // Повторно не логиним общий demo-аккаунт: политика реестра сессий
    // намеренно блокирует параллельные входы с другого устройства.
    const available = await confectionerContext.get(APP + "/api/inquiries?filter=available", {
      headers: { Authorization: "Bearer " + confectionerToken },
    });
    expect(available.ok(), await available.text()).toBeTruthy();
    const availableBody = await available.json();
    expect(availableBody.inquiries.some((item: { id: string }) => item.id === result.inquiryId)).toBe(true);
  });
});
