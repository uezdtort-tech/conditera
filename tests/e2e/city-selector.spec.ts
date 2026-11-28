import { expect, test } from "@playwright/test";

test.describe("city selector", () => {
  test("loads major cities, searches, persists selection and exposes it in the header", async ({ page, context }) => {
    await context.grantPermissions([], { origin: "http://127.0.0.1:3000" }).catch(() => undefined);
    await page.goto("/");
    await expect(page.getByRole("button", { name: /выбрать город|выбранный город/i })).toBeVisible();

    const majorResponse = await page.request.get("/api/cities/major");
    expect(majorResponse.ok()).toBeTruthy();
    const majorPayload = await majorResponse.json();
    expect(majorPayload.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Казань", slug: "kazan", isMajor: true }),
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
  });
});
