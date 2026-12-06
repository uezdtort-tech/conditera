import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function jsonError(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

export async function GET(request: NextRequest) {
  const user = await getUserFromRequest(request);
  if (!user) return jsonError("Не авторизован", 401);

  const { data, error } = await supabaseAdmin
    .from("profile_city_preferences")
    .select("city_id,is_favorite,include_in_search,city:cities(id,name,slug,region,latitude,longitude,is_major)")
    .eq("user_id", user.id)
    .order("created_at", { ascending: true });

  if (error) {
    console.error("[profile/locations] GET:", error.message);
    return jsonError("Не удалось загрузить сохранённые локации", 503);
  }

  return NextResponse.json({
    locations: (data ?? []).map((row) => ({
      city: row.city,
      isFavorite: Boolean(row.is_favorite),
      includeInSearch: Boolean(row.include_in_search),
    })),
  });
}

export async function POST(request: NextRequest) {
  const user = await getUserFromRequest(request);
  if (!user) return jsonError("Не авторизован", 401);

  let body: unknown;
  try { body = await request.json(); } catch { return jsonError("Некорректный JSON", 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonError("Ожидается объект настроек локации", 400);
  }

  const payload = body as Record<string, unknown>;
  const cityId = typeof payload.cityId === "string" ? payload.cityId.trim() : "";
  const isFavorite = payload.isFavorite;
  const includeInSearch = payload.includeInSearch;
  if (!cityId || cityId.length > 100) return jsonError("Не указан корректный город", 400);
  if (typeof isFavorite !== "boolean" || typeof includeInSearch !== "boolean") {
    return jsonError("Нужны логические значения избранного и поиска", 400);
  }

  if (!isFavorite && !includeInSearch) {
    const { error } = await supabaseAdmin
      .from("profile_city_preferences")
      .delete()
      .eq("user_id", user.id)
      .eq("city_id", cityId);
    if (error) {
      console.error("[profile/locations] DELETE:", error.message);
      return jsonError("Не удалось удалить локацию", 503);
    }
    return NextResponse.json({ success: true, removed: true });
  }

  const { data: city, error: cityError } = await supabaseAdmin
    .from("cities")
    .select("id")
    .eq("id", cityId)
    .eq("is_active", true)
    .maybeSingle();
  if (cityError || !city) return jsonError("Город не найден или недоступен", 404);

  const { error } = await supabaseAdmin
    .from("profile_city_preferences")
    .upsert({
      user_id: user.id,
      city_id: cityId,
      is_favorite: isFavorite,
      include_in_search: includeInSearch,
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id,city_id" });

  if (error) {
    console.error("[profile/locations] UPSERT:", error.message);
    return jsonError("Не удалось сохранить локацию", 503);
  }

  return NextResponse.json({ success: true, cityId, isFavorite, includeInSearch });
}

export async function DELETE(request: NextRequest) {
  const user = await getUserFromRequest(request);
  if (!user) return jsonError("Не авторизован", 401);
  const cityId = request.nextUrl.searchParams.get("cityId")?.trim();
  if (!cityId) return jsonError("Не указан город", 400);

  const { error } = await supabaseAdmin
    .from("profile_city_preferences")
    .delete()
    .eq("user_id", user.id)
    .eq("city_id", cityId);

  if (error) {
    console.error("[profile/locations] DELETE:", error.message);
    return jsonError("Не удалось удалить локацию", 503);
  }
  return NextResponse.json({ success: true });
}
