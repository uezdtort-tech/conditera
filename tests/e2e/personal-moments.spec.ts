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

test.describe("Adaptive Ecosystem — Personal Moments", () => {
  test.use({ extraHTTPHeaders: { "x-real-ip": "10.249.249.251" } });

  test("покупатель получает предложение, добавляет планировщик и управляет личным событием", async ({ page }) => {
    test.setTimeout(120_000);
    const hostname = new URL(BASE_URL).hostname;
    if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) {
      throw new Error("Проверка личного календаря разрешена только против локального тестового сервера.");
    }

    const title = `E2E — семейный праздник ${Date.now()}`;
    let personalizationEnabled = false;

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

      await expect(page.getByRole("heading", { name: "Ваше адаптивное пространство" })).toBeVisible();
      await page.getByRole("button", { name: "Включить персонализацию" }).click();
      personalizationEnabled = true;
      await expect(page.getByRole("button", { name: "Отключить" })).toBeVisible();

      const eventStatuses = await page.evaluate(async () => {
        const tokenResponse = await fetch("/api/csrf-token", { credentials: "include" });
        const { token } = await tokenResponse.json() as { token: string };
        const statuses: number[] = [];
        for (let index = 0; index < 2; index += 1) {
          const response = await fetch("/api/adaptive/events", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json", "x-csrf-token": token },
            body: JSON.stringify({ eventType: "assistant_topic", contextKey: "family_event" }),
          });
          statuses.push(response.status);
        }
        return statuses;
      });
      expect(eventStatuses).toEqual([202, 202]);

      await page.reload();
      const suggestion = page.getByText("Планировщик праздника", { exact: true });
      await expect(suggestion).toBeVisible();
      await expect(page.getByText("Предложено, потому что вы планировали семейные события.", { exact: true })).toBeVisible();

      const suggestionCard = suggestion.locator("..");
      await suggestionCard.getByRole("button", { name: /Добавить/ }).click();
      await expect(page.getByRole("link", { name: "Открыть инструмент" })).toBeVisible();
      await page.getByRole("link", { name: "Открыть инструмент" }).click();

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
      try {
        await page.goto(`${BASE_URL}/dashboard`);
        await page.getByRole("heading", { name: "Ваше адаптивное пространство" }).waitFor({ timeout: 10_000 });
        const removeWidget = page.getByRole("button", { name: "Убрать Планировщик праздника" });
        if (await removeWidget.count()) {
          await removeWidget.click();
          await expect(page.getByRole("link", { name: "Открыть инструмент" })).toHaveCount(0);
        }

        const disable = page.getByRole("button", { name: "Отключить" });
        if (personalizationEnabled && await disable.count()) {
          await disable.click();
          await expect(page.getByRole("button", { name: "Включить персонализацию" })).toBeVisible();
        }

        const clearHistory = page.getByRole("button", { name: "Очистить историю интересов" });
        if (await clearHistory.count()) {
          page.once("dialog", (dialog) => dialog.accept());
          await clearHistory.click();
          await expect(page.getByRole("button", { name: "Очистить историю интересов" })).toHaveCount(0);
        }

        const logout = page.getByRole("button", { name: /Выйти/ }).first();
        if (await logout.count()) await logout.click();
      } catch {
        // Cleanup is best-effort; the test assertion remains the primary result.
      }
    }
  });
});
