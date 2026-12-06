import { expect, test } from "@playwright/test";

const PUBLIC_PAGES = [
  { name: "home", path: "/" },
  { name: "catalog", path: "/catalog" },
  { name: "confectioners", path: "/confectioners" },
  { name: "recipes", path: "/recipes" },
  { name: "faq", path: "/faq" },
] as const;

const VIEWPORTS = [
  { name: "mobile-390", width: 390, height: 844 },
  { name: "tablet-768", width: 768, height: 1024 },
  { name: "desktop-1280", width: 1280, height: 800 },
  { name: "desktop-1440", width: 1440, height: 900 },
] as const;

test.describe("Interface visual and responsive acceptance", () => {
  test("public pages render at mobile, tablet and desktop widths without horizontal overflow", async ({ page }, testInfo) => {
    // Один тест последовательно открывает 20 комбинаций страницы/viewport.
    test.setTimeout(90_000);
    const audit: Array<Record<string, unknown>> = [];

    for (const viewport of VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });

      for (const route of PUBLIC_PAGES) {
        const response = await page.goto(route.path, { waitUntil: "domcontentloaded" });
        expect(response, `${route.path} must return a document response`).not.toBeNull();
        expect(response!.status(), `${route.path} returned HTTP ${response!.status()} at ${viewport.name}`).toBeLessThan(400);

        await expect(page.locator("body")).not.toBeEmpty();
        // DOMContentLoaded ещё не означает, что клиентский маршрут Next.js
        // гидратировался. Измеряем страницу только после появления содержимого main.
        await expect(page.locator("main")).not.toBeEmpty({ timeout: 15_000 });
        if (route.path === "/faq") {
          await page.waitForLoadState("networkidle");
          await expect(page.getByRole("heading", { name: "Часто задаваемые вопросы", exact: true })).toBeVisible({ timeout: 15_000 });
          const accordionQuestion = page.getByRole("button", { name: "Как сделать заказ на платформе?", exact: true });
          if (await accordionQuestion.count()) {
            await expect(accordionQuestion).toBeVisible({ timeout: 15_000 });
          } else {
            const cmsText = (await page.locator("main").innerText()).trim();
            expect(cmsText.length, "published FAQ CMS page must contain readable content").toBeGreaterThan(80);
          }
          await expect(page.locator("main")).not.toContainText(/\\n|## FAQ/);
        }
        // Измеряем геометрию после первого кадра. Не ждём fonts.ready:
        // в mobile emulation браузер может не завершить загрузку webfont
        // до screenshot, а это не должно блокировать responsive-проверку.
        await page.evaluate(() =>
          new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
        );

        const metrics = await page.evaluate(() => {
          const root = document.documentElement;
          const body = document.body;
          const visible = (element: Element) => {
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
          };
          const unnamedButtons = Array.from(document.querySelectorAll("button"))
            .filter(visible)
            .filter((button) => !(
              button.getAttribute("aria-label")?.trim() ||
              button.getAttribute("title")?.trim() ||
              button.textContent?.trim() ||
              button.querySelector("img[alt], svg title")
            )).length;
          const unnamedInputs = Array.from(document.querySelectorAll("input, textarea, select"))
            .filter(visible)
            .filter((field) => {
              const id = field.getAttribute("id");
              return !(
                field.getAttribute("aria-label")?.trim() ||
                field.getAttribute("aria-labelledby")?.trim() ||
                field.getAttribute("title")?.trim() ||
                (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) ||
                field.closest("label")
              );
            }).length;
          return {
            viewportWidth: window.innerWidth,
            documentWidth: Math.max(root.scrollWidth, body.scrollWidth),
            documentHeight: Math.max(root.scrollHeight, body.scrollHeight),
            horizontalOverflow: Math.max(root.scrollWidth, body.scrollWidth) > window.innerWidth + 1,
            mainLandmarks: document.querySelectorAll("main, [role=main]").length,
            h1Count: document.querySelectorAll("h1").length,
            visibleButtons: Array.from(document.querySelectorAll("button")).filter(visible).length,
            unnamedButtons,
            unnamedInputs,
            brokenImages: Array.from(document.images).filter((image) => image.loading !== "lazy" && image.complete && image.currentSrc && image.naturalWidth === 0).length,
            overflowingElements: Array.from(document.querySelectorAll("body *"))
              .map((element) => {
                const rect = element.getBoundingClientRect();
                return {
                  tag: element.tagName.toLowerCase(),
                  id: element.id || null,
                  className: typeof element.className === "string" ? element.className.slice(0, 160) : null,
                  left: Math.round(rect.left),
                  right: Math.round(rect.right),
                  width: Math.round(rect.width),
                  text: (element.textContent || "").trim().slice(0, 60),
                };
              })
              .filter((element) => element.width > 0 && (element.left < -1 || element.right > window.innerWidth + 1))
              .sort((a, b) => b.right - a.right)
              .slice(0, 8),
          };
        });

        audit.push({ page: route.path, viewport: viewport.name, ...metrics });
        expect(metrics.horizontalOverflow, `${route.path} has horizontal overflow at ${viewport.width}px: ${JSON.stringify(metrics)}`).toBe(false);
        expect(metrics.brokenImages, `${route.path} has broken images at ${viewport.width}px`).toBe(0);

        await testInfo.attach(`ui-${route.name}-${viewport.name}`, {
          body: await page.screenshot({ fullPage: false, animations: "disabled" }),
          contentType: "image/png",
        });
      }
    }

    await testInfo.attach("interface-audit-metrics.json", {
      body: Buffer.from(JSON.stringify(audit, null, 2)),
      contentType: "application/json",
    });
  });
});
