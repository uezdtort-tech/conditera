import type { MetadataRoute } from "next";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://conditera.ru";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: [
          "/api/",
          "/admin",
          "/admin/",
          "/dashboard",
          "/dashboard/",
          "/checkout",
          "/profile",
          "/profile/",
          "/orders",
          "/orders/",
        ],
      },
    ],
    sitemap: new URL("/sitemap.xml", APP_URL).toString(),
    host: APP_URL,
  };
}
