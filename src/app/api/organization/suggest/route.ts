/**
 * GET /api/organization/suggest?q=...
 *
 * Auto-complete organization name/INN through DaData.
 * Returns up to 5 matches with INN, OGRN, name, address — for form auto-fill.
 *
 * Public registry lookup for registration; protected by per-IP rate limiting.
 */
import { NextRequest, NextResponse } from "next/server";
import { rateLimit, getClientIP } from "@/lib/rate-limit";
import { suggestOrganizations, isDaDataConfigured } from "@/lib/dadata";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const q = (searchParams.get("q") || "").trim();
    if (q.length > 200) return NextResponse.json({ error: "Слишком длинный запрос" }, { status: 400 });

    const limit = await rateLimit({ key: `dadata-party:${getClientIP(req)}`, limit: 30, windowMs: 60_000 });
    if (!limit.success) {
      return NextResponse.json({ error: "Слишком много запросов к поиску организаций" }, {
        status: 429,
        headers: { "Retry-After": String(limit.retryAfterSec) },
      });
    }

    if (q.length < 2) {
      return NextResponse.json({ suggestions: [] });
    }

    if (!isDaDataConfigured()) {
      return NextResponse.json({
        suggestions: [],
        warning: "DaData API не настроена. Укажите DADATA_API_KEY в .env для автозаполнения.",
      });
    }

    const suggestions = await suggestOrganizations(q);
    return NextResponse.json({ suggestions });
  } catch (error) {
    console.error("GET /api/organization/suggest error:", error);
    return NextResponse.json(
      { error: "Внутренняя ошибка сервера" },
      { status: 500 }
    );
  }
}
