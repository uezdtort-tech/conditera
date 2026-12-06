import { expect, test } from "@playwright/test";

const BASE_URL = (process.env.E2E_BASE_URL || process.env.E2E_APP_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const CUSTOMER_EMAIL = process.env.PROFILE_E2E_CUSTOMER_EMAIL || "profile-customer-local@e2e.conditera.test";
const DEMO_PASSWORD = "Demo123!";

function dateAfterDays(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

test.describe("Personal Moments — личный календарь", () => {
  test.use({ extraHTTPHeaders: { "x-real-ip": "10.249.249.251" } });

  test("покупатель создаёт и удаляет личное событие через интерфейс", async ({ page }) => {
    test.setTimeout(90_000);
    const hostname = new URL(BASE_URL).hostname;
    if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) {
      throw new Error("Проверка личного календаря разрешена только против локального тестового сервера.");
    }

    const title = `E2E — семейный праздник ${Date.now()}`;

    try {
      await page.goto(`${BASE_URL}/login`);
      await page.locator("#login-email").fill(CUSTOMER_EMAIL);
      await page.locator("#login-password").fill(DEMO_PASSWORD);
      const loginPromise = page.waitForResponse((response) =>
        response.url().endsWith("/api/auth/login") && response.request().method() === "POST",
      );
      await page.getByRole("button", { name: "Войти", exact: true }).click();
      const login = await loginPromise;
      expect(login.status(), await login.text()).toBe(200);
      await page.waitForURL(/\/dashboard/, { timeout: 20_000 });

      await page.goto(`${BASE_URL}/moments`);
      await expect(page.getByRole("heading", { name: "Моменты, которые важны" })).toBeVisible();

      await page.locator('input[placeholder="Например, юбилей мамы"]').fill(title);
      await page.locator("select").first().selectOption("family_gathering");
      await page.locator('input[type="date"]').fill(dateAfterDays(5));
      const createResponsePromise = page.waitForResponse((response) =>
        response.url().endsWith("/api/moments") && response.request().method() === "POST",
      );
      await page.getByRole("button", { name: "Сохранить событие" }).click();

      const createResponse = await createResponsePromise;
      expect(createResponse.status(), await createResponse.text()).toBe(201);
      await expect(page.getByText(title, { exact: true })).toBeVisible();

      const deleteButton = page.getByRole("button", { name: `Удалить событие: ${title}` });
      const deleteResponsePromise = page.waitForResponse((response) =>
        response.url().endsWith("/api/moments") && response.request().method() === "DELETE",
      );
      await deleteButton.click();
      const deleteResponse = await deleteResponsePromise;
      expect(deleteResponse.status(), await deleteResponse.text()).toBe(200);
      await expect(page.getByText(title, { exact: true })).toHaveCount(0);
    } finally {
      await page.goto(`${BASE_URL}/dashboard`).catch(() => undefined);
      const logout = page.getByRole("button", { name: /Выйти/ }).first();
      if (await logout.count()) await logout.click().catch(() => undefined);
    }
  });
});
