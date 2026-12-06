import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";

const ALLOWED_CONTEXTS: Record<string, Set<string>> = {
  catalog_search: new Set(["cakes", "desserts", "pastries", "candy_bars", "wedding_cakes", "kids_cakes"]),
  assistant_topic: new Set([
    "cake_design",
    "event_planning",
    "budget",
    "delivery",
    "ingredients",
    "production",
    "pricing",
    "gift_ideas",
    "important_dates",
    "family_event",
    "celebration",
  ]),
  feature_used: new Set(["cake_builder", "cost_calculator", "calendar", "inventory", "orders"]),
};

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Необходима авторизация" }, { status: 401 });

  const limit = await rateLimit({ key: `adaptive-events:${user.id}`, limit: 30, windowMs: 15 * 60_000 });
  if (!limit.success) {
    return NextResponse.json(
      { error: "Слишком много сигналов активности. Попробуйте позже." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  const body = await request.json().catch(() => null) as { eventType?: unknown; contextKey?: unknown } | null;
  if (!body || typeof body.eventType !== "string" || typeof body.contextKey !== "string") {
    return NextResponse.json({ error: "Ожидаются eventType и contextKey" }, { status: 400 });
  }
  const allowed = ALLOWED_CONTEXTS[body.eventType];
  if (!allowed || !allowed.has(body.contextKey)) {
    return NextResponse.json({ error: "Такой сигнал интереса не поддерживается" }, { status: 422 });
  }

  const { data: profile, error: profileError } = await supabaseAdmin
    .from("adaptive_profiles")
    .select("personalization_enabled")
    .eq("user_id", user.id)
    .maybeSingle();
  if (profileError) {
    console.error("[adaptive/events] consent lookup failed:", profileError.message);
    return NextResponse.json({ error: "Не удалось проверить настройки персонализации" }, { status: 500 });
  }
  if (!profile?.personalization_enabled) {
    return NextResponse.json({ accepted: false, reason: "personalization_disabled" }, { status: 202 });
  }

  const { error } = await supabaseAdmin.from("adaptive_events").insert({
    user_id: user.id,
    event_type: body.eventType,
    context_key: body.contextKey,
  });
  if (error) {
    console.error("[adaptive/events] insert failed:", error.message);
    return NextResponse.json({ error: "Не удалось сохранить сигнал" }, { status: 500 });
  }
  return NextResponse.json({ accepted: true }, { status: 202 });
}
