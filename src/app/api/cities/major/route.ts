import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { majorCitiesParamsSchema } from "@/lib/validations/city";
import type { PaginationMeta } from "@/types/city";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

export async function GET(request: NextRequest) {
  const parsed = majorCitiesParamsSchema.safeParse({
    page: request.nextUrl.searchParams.get("page") ?? undefined,
    limit: request.nextUrl.searchParams.get("limit") ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json(
      { data: [], error: { code: "INVALID_QUERY", message: "Некорректные параметры пагинации" } },
      { status: 400 },
    );
  }

  const { page, limit } = parsed.data;
  const from = (page - 1) * limit;
  const to = from + limit - 1;
  const { data, count, error } = await supabaseAdmin
    .from("cities")
    .select("id,name,slug,region,latitude,longitude,is_major", { count: "exact" })
    .eq("is_active", true)
    .eq("is_major", true)
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true })
    .range(from, to);

  if (error) {
    console.error("[cities/major]", error.message);
    return NextResponse.json(
      { data: [], error: { code: "CITY_LIST_FAILED", message: "Не удалось загрузить список городов" } },
      { status: 503 },
    );
  }

  return NextResponse.json(
    {
      data: (data ?? []).map((row) => ({
        id: String(row.id),
        name: row.name,
        slug: row.slug,
        region: row.region ?? null,
        latitude: row.latitude == null ? null : Number(row.latitude),
        longitude: row.longitude == null ? null : Number(row.longitude),
        isMajor: Boolean(row.is_major),
      })),
      meta: createPaginationMeta(count ?? 0, page, limit),
    },
    { headers: { "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600" } },
  );
}
