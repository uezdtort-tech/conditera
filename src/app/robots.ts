/**
 * П.23: Динамический robots.txt через Next.js metadata route.
 *
 * Запрещает индексацию приватных кабинетов, API, checkout и заказов.
 * Социальные краулеры получают доступ к публичным страницам для OG-превью,
 * но не переопределяют запрет индексации приватных URL для Google/Bing.
 */
import type { MetadataRoute } from "next";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: [
          "/dashboard",
          "/dashboard/*",
          "/api",
          "/api/*",
          "/checkout",
          "/admin",
          "/admin/*",
          "/profile",
          "/profile/*",
          "/orders",
          "/orders/*",
        ],
      },
      {
        userAgent: ["Twitterbot", "facebookexternalhit", "LinkedInBot", "TelegramBot", "SkypeUriPreview"],
        allow: "/",
      },
    ],
    sitemap: `${APP_URL}/sitemap.xml`,
    host: APP_URL,
  };
}
