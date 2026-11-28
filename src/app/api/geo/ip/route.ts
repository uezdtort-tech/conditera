import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: NextRequest) {
  const edgeCity = request.headers.get("x-vercel-ip-city") || request.headers.get("cf-ipcity");
  const edgeRegion = request.headers.get("x-vercel-ip-country-region") || request.headers.get("cf-region");
  let detectedName = edgeCity ? decodeURIComponent(edgeCity.replace(/\+/g, " ")) : "";
  let confidence: "high" | "medium" | "low" = edgeCity ? "medium" : "low";
  // No edge geolocation headers: use IPinfo-compatible ipwho.is endpoint.
  // The user's IP is sent only server-to-server; it is never exposed in the response.
  if (!detectedName) {
    try {
      const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
      const realIp = request.headers.get("x-real-ip")?.trim();
      const ip = forwarded || realIp || "";
      const endpoint = ip && !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
        ? `https://ipwho.is/${encodeURIComponent(ip)}` : "https://ipwho.is/";
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(2500), cache: "no-store" });
      const result = await response.json();
      if (result?.success && typeof result.city === "string") {
        detectedName = result.city;
        confidence = "medium";
      }
    } catch { /* IP lookup is best-effort; user can select manually. */ }
  }
  if (detectedName) {
    const { data } = await supabaseAdmin.from("cities").select("id,name,slug,region,latitude,longitude,is_major")
      .eq("is_active", true).ilike("name", detectedName).limit(1).maybeSingle();
    if (data) return NextResponse.json({ data: { city: {
      id: String(data.id), name: data.name, slug: data.slug, region: data.region ?? null,
      latitude: data.latitude == null ? null : Number(data.latitude), longitude: data.longitude == null ? null : Number(data.longitude),
      isMajor: Boolean(data.is_major),
    }, source: "ip", confidence } });
  }
  const { data: fallback } = await supabaseAdmin.from("cities").select("id,name,slug")
    .eq("slug", "moskva").eq("is_active", true).maybeSingle();
  return NextResponse.json({ data: { city: null, source: "ip", confidence: "none",
    fallback: fallback ? { id: String(fallback.id), name: fallback.name, slug: fallback.slug } : { id: "moskva", name: "Москва", slug: "moskva" } } });
}
