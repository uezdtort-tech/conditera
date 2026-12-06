import { expect, test } from "@playwright/test";

test.describe("city selector", () => {
  test("search matches both Cyrillic and Latin city queries", async ({ request }) => {
    const cyrillic = await request.get("/api/cities/search?q=%D0%BA%D0%B0%D0%B7&limit=5");
    expect(cyrillic.ok()).toBeTruthy();
    const cyrillicPayload = await cyrillic.json();
    expect(cyrillicPayload.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Казань", slug: "kazan" }),
    ]));

    const latin = await request.get("/api/cities/search?q=kazan&limit=5");
    expect(latin.ok()).toBeTruthy();
    const latinPayload = await latin.json();
    expect(latinPayload.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Казань", slug: "kazan" }),
    ]));
  });

  test("returns paginated city APIs and restores manual selection after reload", async ({ page, context }) => {
    await context.grantPermissions([], { origin: "http://127.0.0.1:3000" }).catch(() => undefined);
    await page.goto("/");
    await expect(page.getByRole("button", { name: /выбрать город|выбранный город/i })).toBeVisible();

    const majorResponse = await page.request.get("/api/cities/major?limit=5&page=1");
    expect(majorResponse.ok()).toBeTruthy();
    const majorPayload = await majorResponse.json();
    expect(majorPayload.data).toHaveLength(5);
    expect(majorPayload.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Москва", slug: "moskva", isMajor: true }),
    ]));
    expect(majorPayload.meta).toMatchObject({
      page: 1, limit: 5, total: expect.any(Number), totalPages: expect.any(Number),
      hasNextPage: true, hasPrevPage: false,
    });
    const secondPageResponse = await page.request.get("/api/cities/major?limit=5&page=2");
    const secondPage = await secondPageResponse.json();
    expect(secondPageResponse.ok()).toBeTruthy();
    expect(secondPage.data).toHaveLength(5);
    expect(secondPage.meta).toMatchObject({ page: 2, limit: 5, hasPrevPage: true });

    const invalidPageResponse = await page.request.get("/api/cities/major?page=0");
    expect(invalidPageResponse.status()).toBe(400);

    const citySearchResponse = await page.request.get("/api/cities/search?q=%D0%BA%D0%B0%D0%B7&limit=12");
    expect(citySearchResponse.ok()).toBeTruthy();
    const citySearchPayload = await citySearchResponse.json();
    expect(citySearchPayload.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Казань", slug: "kazan" }),
    ]));

    await page.getByRole("button", { name: /выбрать город|выбранный город/i }).click();
    const search = page.getByRole("textbox", { name: "Поиск города" });
    await search.fill("каз");
    await expect(page.getByRole("button", { name: /Казань/ })).toBeVisible();
    await page.getByRole("button", { name: /Казань/ }).click();

    await expect(page.getByRole("button", { name: /Выбранный город: Казань/i })).toBeVisible();
    await expect.poll(async () => page.evaluate(() => localStorage.getItem("selected_city_slug"))).toBe("kazan");
    const cookies = await context.cookies();
    expect(decodeURIComponent(cookies.find((cookie) => cookie.name === "selected_city_name")?.value || "")).toBe("Казань");

    await page.reload();
    await expect(page.getByRole("button", { name: /Выбранный город: Казань/i })).toBeVisible();
  });

  test("stores and removes favorite cities and multi-city search locations", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /выбрать город|выбранный город/i }).click();
    await page.getByRole("textbox", { name: "Поиск города" }).fill("каз");
    await expect(page.getByRole("button", { name: /Казань/ })).toBeVisible();

    await page.getByRole("button", { name: "Добавить Казань в избранное" }).click();
    await page.getByRole("button", { name: "Добавить Казань в поиск" }).click();
    await expect(page.getByText("Избранные города")).toBeVisible();
    await expect(page.getByText("Локации поиска")).toBeVisible();

    await page.reload();
    await page.getByRole("button", { name: /выбрать город|выбранный город/i }).click();
    await expect(page.getByRole("button", { name: "Убрать Казань из избранного" }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Убрать Казань из поиска" }).first()).toBeVisible();

    await page.getByRole("button", { name: "Убрать Казань из избранного" }).first().click();
    await page.getByRole("button", { name: "Убрать Казань из поиска" }).first().click();
    await expect(page.getByText("Избранные города")).toHaveCount(0);
    await expect(page.getByText("Локации поиска")).toHaveCount(0);
  });

  test("persists light, dark, system modes and five palettes", async ({ page }) => {
    await page.goto("/");
    const mode = page.locator("#conditera-theme-mode:visible").first();
    const palette = page.locator("#conditera-theme-palette:visible").first();
    await expect(mode).toBeVisible();
    await expect(palette).toBeVisible();

    await mode.selectOption("dark");
    await expect(page.locator("html")).toHaveClass(/dark/);
    for (const value of ["pistachio", "lavender", "citrus", "ocean", "berry"]) {
      await palette.selectOption(value);
      await expect.poll(() => page.locator("html").getAttribute("data-palette")).toBe(value);
    }

    await page.emulateMedia({ colorScheme: "dark" });
    await mode.selectOption("system");
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.locator("html")).not.toHaveClass(/dark/);

    await page.reload();
    await expect(page.locator("#conditera-theme-mode:visible").first()).toHaveValue("system");
    await expect(page.locator("#conditera-theme-palette:visible").first()).toHaveValue("berry");
  });

});
