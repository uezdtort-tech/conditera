import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reverseGeoBodySchema } from "@/lib/validations/city";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function distanceKm(a: number, b: number, c: number, d: number) {
  const rad = (v: number) => v * Math.PI / 180;
  const x = rad(c-a), y = rad(d-b);
  const h = Math.sin(x/2)**2 + Math.cos(rad(a))*Math.cos(rad(c))*Math.sin(y/2)**2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1-h));
}
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const parsed = reverseGeoBodySchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: { code: "INVALID_COORDINATES", message: "Некорректные координаты" } }, { status: 400 });
  const { latitude, longitude } = parsed.data;
  const { data, error } = await supabaseAdmin.from("cities")
    .select("id,name,slug,region,latitude,longitude,is_major").eq("is_active", true)
    .not("latitude", "is", null).not("longitude", "is", null);
  if (error || !data?.length) return NextResponse.json({ error: { code: "GEO_LOOKUP_FAILED", message: "Не удалось определить город" } }, { status: 503 });
  const ranked = data.map((r: any) => ({ city: {
    id: String(r.id), name: r.name, slug: r.slug, region: r.region ?? null,
    latitude: Number(r.latitude), longitude: Number(r.longitude), isMajor: Boolean(r.is_major),
  }, distance: distanceKm(latitude, longitude, Number(r.latitude), Number(r.longitude)) }))
    .sort((a,b) => a.distance-b.distance);
  const nearest = ranked[0];
  if (nearest.distance <= 50) return NextResponse.json({ data: { city: nearest.city, distance: Math.round(nearest.distance), source: "geolocation" } });
  return NextResponse.json({ data: { city: null, nearest: { ...nearest.city, distance: Math.round(nearest.distance) }, source: "geolocation" } });
}
