import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
export const runtime = "nodejs";
export const revalidate = 300;
export async function GET() {
  const { data, error } = await supabaseAdmin.from("cities")
    .select("id,name,slug,region,latitude,longitude,is_major").eq("is_active", true)
    .eq("is_major", true).order("sort_order", { ascending: true }).limit(30);
  if (error) return NextResponse.json({ data: [], error: { code: "CITY_LIST_FAILED", message: "Не удалось загрузить список городов" } }, { status: 503 });
  return NextResponse.json({ data: (data ?? []).map((r: any) => ({
    id: String(r.id), name: r.name, slug: r.slug, region: r.region ?? null,
    latitude: r.latitude == null ? null : Number(r.latitude), longitude: r.longitude == null ? null : Number(r.longitude),
    isMajor: Boolean(r.is_major),
  })) }, { headers: { "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600" } });
}
