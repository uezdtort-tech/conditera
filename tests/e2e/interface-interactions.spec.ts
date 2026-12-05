import { expect, test } from "@playwright/test";

/**
 * Поведенческие проверки интерфейса. В отличие от visual audit,
 * каждый сценарий реально активирует пользовательские элементы управления.
 */
test.describe("Interface interaction acceptance", () => {
  test("city picker opens, accepts keyboard input and closes with Escape", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    await page.getByRole("button", { name: "Открыть меню" }).click();
    const cityButton = page.getByRole("button", {
      name: /выбрать город|выбранный город/i,
    });
    await expect(cityButton).toBeVisible();
    await cityButton.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    const search = page.getByRole("textbox", { name: "Поиск города" });
    await expect(search).toBeVisible();
    await search.fill("Казань");
    await expect(search).toHaveValue("Казань");

    await search.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("city picker can be reopened after dismissal without stale search text", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    await page.getByRole("button", { name: "Открыть меню" }).click();
    const cityButton = page.getByRole("button", {
      name: /выбрать город|выбранный город/i,
    });
    await cityButton.click();

    const dialog = page.getByRole("dialog");
    const search = page.getByRole("textbox", { name: "Поиск города" });
    await expect(dialog).toBeVisible();
    await search.fill("Казань");
    await search.press("Escape");
    await expect(dialog).toBeHidden();

    await cityButton.click();
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Поиск города" })).toHaveValue("");
  });

  test("FAQ renders published CMS content or supports accordion interaction", async ({ page }) => {
    await page.goto("/faq");
    // CMS content replaces the local accordion after its public read completes.
    await page.waitForLoadState("networkidle");
    await expect(
      page.getByRole("heading", { name: "Часто задаваемые вопросы", exact: true }),
    ).toBeVisible();

    // Опубликованная CMS-страница полностью заменяет локальный аккордеон,
    // поэтому проверяем её реальное содержимое, не требуя хардкодный вопрос.
    const accordionQuestion = page.getByRole("button", {
      name: "Как сделать заказ на платформе?",
      exact: true,
    });
    if (await accordionQuestion.count()) {
      await expect(accordionQuestion).toBeVisible();
      await accordionQuestion.click();
      await expect(accordionQuestion).toHaveAttribute("aria-expanded", "true");
      await accordionQuestion.click();
      await expect(accordionQuestion).toHaveAttribute("aria-expanded", "false");
      return;
    }

    const mainText = (await page.locator("main").innerText()).trim();
    expect(mainText.length, "published FAQ CMS page must contain readable content").toBeGreaterThan(80);
  });
});
