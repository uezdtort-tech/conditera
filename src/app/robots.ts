/**
 * Robots policy for Conditera.
 * Public marketplace pages are indexable; account, payment and API surfaces are not.
 */
import type { MetadataRoute } from "next";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://conditera.ru";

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
        userAgent: ["Googlebot", "Bingbot", "Twitterbot", "facebookexternalhit", "LinkedInBot", "TelegramBot", "SkypeUriPreview"],
        allow: "/",
      },
    ],
    sitemap: `${APP_URL.replace(/\/$/, "")}/sitemap.xml`,
    host: APP_URL,
  };
}
