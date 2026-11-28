import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { citiesSearchParamsSchema } from "@/lib/validations/city";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function mapCity(row: any) {
  return { id: String(row.id), name: row.name, slug: row.slug, region: row.region ?? null,
    latitude: row.latitude == null ? null : Number(row.latitude),
    longitude: row.longitude == null ? null : Number(row.longitude), isMajor: Boolean(row.is_major) };
}
export async function GET(request: NextRequest) {
  const parsed = citiesSearchParamsSchema.safeParse({
    q: request.nextUrl.searchParams.get("q") ?? "",
    limit: request.nextUrl.searchParams.get("limit") ?? undefined,
  });
  if (!parsed.success) return NextResponse.json({ data: [], error: { code: "INVALID_QUERY", message: "Введите не менее двух символов" } }, { status: 400 });
  const { q, limit } = parsed.data;
  if (q.length < 2) return NextResponse.json({ data: [], meta: { query: q, total: 0, limit } });
  const { data, error } = await supabaseAdmin.from("cities")
    .select("id,name,slug,region,latitude,longitude,is_major")
    .eq("is_active", true).or(`name.ilike.%${q.replace(/[,%()]/g, " ")}%,region.ilike.%${q.replace(/[,%()]/g, " ")}%`)
    .order("is_major", { ascending: false }).order("sort_order", { ascending: true }).limit(limit);
  if (error) {
    console.error("[cities/search]", error.message);
    return NextResponse.json({ data: [], error: { code: "CITY_SEARCH_FAILED", message: "Не удалось выполнить поиск городов" } }, { status: 503 });
  }
  const cities = (data ?? []).map(mapCity);
  return NextResponse.json({ data: cities, meta: { query: q, total: cities.length, limit } }, { headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" } });
}
