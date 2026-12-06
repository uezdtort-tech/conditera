import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { citiesSearchParamsSchema } from "@/lib/validations/city";
import type { PaginationMeta } from "@/types/city";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function mapCity(row: {
  id: string;
  name: string;
  slug: string;
  region: string | null;
  latitude: number | null;
  longitude: number | null;
  is_major: boolean;
}) {
  return {
    id: String(row.id),
    name: row.name,
    slug: row.slug,
    region: row.region ?? null,
    latitude: row.latitude == null ? null : Number(row.latitude),
    longitude: row.longitude == null ? null : Number(row.longitude),
    isMajor: Boolean(row.is_major),
  };
}

function createPaginationMeta(total: number, page: number, limit: number): PaginationMeta {
  const totalPages = Math.ceil(total / limit) || 1;
  return {
    page,
    limit,
    total,
    totalPages,
    hasNextPage: page < totalPages,
    hasPrevPage: page > 1,
  };
}

// Slug — ASCII-ключ города. Ищем по нему, чтобы поиск кириллицей не зависел
// от локали/collation PostgreSQL (ILIKE для кириллицы в локали C не приводит
// регистр). Поддерживается также ввод латиницей.
function toCitySlugQuery(value: string): string {
  const transliteration: Record<string, string> = {
    а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh",
    з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o",
    п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts",
    ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e",
    ю: "yu", я: "ya",
  };
  return value
    .toLocaleLowerCase("ru-RU")
    .replace(/[а-яё]/g, (char) => transliteration[char] ?? char)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export async function GET(request: NextRequest) {
  const parsed = citiesSearchParamsSchema.safeParse({
    q: request.nextUrl.searchParams.get("q") ?? "",
    page: request.nextUrl.searchParams.get("page") ?? undefined,
    limit: request.nextUrl.searchParams.get("limit") ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json(
      { data: [], error: { code: "INVALID_QUERY", message: "Укажите поисковый запрос и корректные параметры пагинации" } },
      { status: 400 },
    );
  }

  const { q, page, limit } = parsed.data;
  if (q.length < 2) {
    return NextResponse.json({
      data: [],
      meta: { query: q, ...createPaginationMeta(0, page, limit) },
    });
  }

  const safeSlugQuery = toCitySlugQuery(q);
  if (!safeSlugQuery) {
    return NextResponse.json({
      data: [],
      meta: { query: q, ...createPaginationMeta(0, page, limit) },
    });
  }

  const from = (page - 1) * limit;
  const to = from + limit - 1;
  const { data, count, error } = await supabaseAdmin
    .from("cities")
    .select("id,name,slug,region,latitude,longitude,is_major", { count: "exact" })
    .eq("is_active", true)
    .ilike("slug", `%${safeSlugQuery}%`)
    .order("is_major", { ascending: false })
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true })
    .range(from, to);

  if (error) {
    console.error("[cities/search]", error.message);
    return NextResponse.json(
      { data: [], error: { code: "CITY_SEARCH_FAILED", message: "Не удалось выполнить поиск городов" } },
      { status: 503 },
    );
  }

  return NextResponse.json(
    {
      data: (data ?? []).map(mapCity),
      meta: { query: q, ...createPaginationMeta(count ?? 0, page, limit) },
    },
    { headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" } },
  );
}
