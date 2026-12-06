import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { isDaDataConfigured, suggestAddresses } from "@/lib/dadata";

/** Authenticated, rate-limited proxy: DaData credentials never reach the browser. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Не авторизован" }, { status: 401 });

  const searchParams = new URL(request.url).searchParams;
  const query = (searchParams.get("q") || "").trim();
  const resolveSelected = searchParams.get("resolve") === "1";
  if (query.length < 3) return NextResponse.json({ suggestions: [] });
  if (query.length > 200) return NextResponse.json({ error: "Слишком длинный запрос" }, { status: 400 });
  if (!isDaDataConfigured()) {
    return NextResponse.json({ suggestions: [], provider: "unavailable" }, { status: 200 });
  }

  const limit = await rateLimit({ key: `dadata-address:${user.userId}`, limit: 30, windowMs: 60_000 });
  if (!limit.success) {
    return NextResponse.json(
      { error: "Слишком много запросов к подсказкам адреса" },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  const suggestions = await suggestAddresses(query, resolveSelected ? 1 : 7);
  return NextResponse.json({ suggestions });
}
