import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";

const OCCASIONS = new Set([
  "birthday", "anniversary", "family_gathering", "wedding",
  "friend_meeting", "corporate", "holiday", "other",
]);
const RELATIONSHIPS = new Set(["family", "partner", "friend", "colleague", "acquaintance", "other"]);

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Необходима авторизация" }, { status: 401 });

  const status = request.nextUrl.searchParams.get("status");
  let query = supabaseAdmin
    .from("personal_moments")
    .select("id, title, occasion_key, person_label, relationship_key, event_date, repeat_yearly, status, created_at")
    .eq("user_id", user.id)
    .order("event_date", { ascending: true })
    .limit(200);

  if (status && ["planned", "completed", "archived"].includes(status)) query = query.eq("status", status);

  const { data, error } = await query;
  if (error) {
    console.error("[moments] list failed:", error.message);
    return NextResponse.json({ error: "Не удалось загрузить личные события" }, { status: 500 });
  }
  return NextResponse.json({ data: data ?? [] });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Необходима авторизация" }, { status: 401 });

  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || Object.keys(body).some((key) => ![
    "title", "occasionKey", "personLabel", "relationshipKey", "eventDate", "repeatYearly",
  ].includes(key))) {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 });
  }

  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (title.length < 1 || title.length > 120) {
    return NextResponse.json({ error: "Название события должно содержать от 1 до 120 символов" }, { status: 422 });
  }
  if (typeof body.occasionKey !== "string" || !OCCASIONS.has(body.occasionKey)) {
    return NextResponse.json({ error: "Выберите тип события" }, { status: 422 });
  }
  if (!validDate(body.eventDate)) {
    return NextResponse.json({ error: "Укажите корректную дату события" }, { status: 422 });
  }
  if (body.personLabel != null && (typeof body.personLabel !== "string" || body.personLabel.trim().length > 80)) {
    return NextResponse.json({ error: "Подпись человека не должна превышать 80 символов" }, { status: 422 });
  }
  if (body.relationshipKey != null && (typeof body.relationshipKey !== "string" || !RELATIONSHIPS.has(body.relationshipKey))) {
    return NextResponse.json({ error: "Некорректный тип отношений" }, { status: 422 });
  }
  if (body.repeatYearly != null && typeof body.repeatYearly !== "boolean") {
    return NextResponse.json({ error: "repeatYearly должен быть логическим значением" }, { status: 422 });
  }

  const { data, error } = await supabaseAdmin
    .from("personal_moments")
    .insert({
      user_id: user.id,
      title,
      occasion_key: body.occasionKey,
      person_label: typeof body.personLabel === "string" && body.personLabel.trim() ? body.personLabel.trim() : null,
      relationship_key: typeof body.relationshipKey === "string" ? body.relationshipKey : null,
      event_date: body.eventDate,
      repeat_yearly: body.repeatYearly === true,
    })
    .select("id, title, occasion_key, person_label, relationship_key, event_date, repeat_yearly, status, created_at")
    .single();

  if (error || !data) {
    console.error("[moments] create failed:", error?.message);
    return NextResponse.json({ error: "Не удалось сохранить событие" }, { status: 500 });
  }
  return NextResponse.json({ data }, { status: 201 });
}

export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Необходима авторизация" }, { status: 401 });

  const body = await request.json().catch(() => null) as { id?: unknown } | null;
  if (typeof body?.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.id)) {
    return NextResponse.json({ error: "Укажите корректный идентификатор события" }, { status: 422 });
  }

  const { data, error } = await supabaseAdmin
    .from("personal_moments")
    .delete()
    .eq("id", body.id)
    .eq("user_id", user.id)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("[moments] delete failed:", error.message);
    return NextResponse.json({ error: "Не удалось удалить событие" }, { status: 500 });
  }
  if (!data) return NextResponse.json({ error: "Событие не найдено" }, { status: 404 });
  return NextResponse.json({ deleted: true });
}
