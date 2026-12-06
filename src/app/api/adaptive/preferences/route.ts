import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";

const CONSENT_VERSION = "2026-12-06";

const DEFAULT_PREFERENCES = {
  personalization_enabled: false,
  activity_history_enabled: false,
  assistant_personalization_enabled: false,
  consent_version: null as string | null,
  consented_at: null as string | null,
};

export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Необходима аутентификация" }, { status: 401 });

  const { data, error } = await supabaseAdmin
    .from("adaptive_user_preferences")
    .select("personalization_enabled, activity_history_enabled, assistant_personalization_enabled, consent_version, consented_at, updated_at")
    .eq("user_id", user.id)
    .maybeSingle();

  if (error) {
    console.error("[adaptive/preferences] read failed:", error.message);
    return NextResponse.json({ error: "Не удалось загрузить настройки персонализации" }, { status: 500 });
  }

  return NextResponse.json({ data: data ?? DEFAULT_PREFERENCES });
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Необходима аутентификация" }, { status: 401 });

  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 });
  }

  const allowedKeys = ["personalization_enabled", "activity_history_enabled", "assistant_personalization_enabled"];
  if (Object.keys(body).some((key) => !allowedKeys.includes(key))) {
    return NextResponse.json({ error: "Переданы неизвестные настройки" }, { status: 422 });
  }
  if (allowedKeys.some((key) => typeof body[key] !== "boolean")) {
    return NextResponse.json({ error: "Все настройки должны иметь логическое значение" }, { status: 422 });
  }

  const personalizationEnabled = body.personalization_enabled as boolean;
  const activityHistoryEnabled = body.activity_history_enabled as boolean;
  const assistantPersonalizationEnabled = body.assistant_personalization_enabled as boolean;

  if (!personalizationEnabled && (activityHistoryEnabled || assistantPersonalizationEnabled)) {
    return NextResponse.json({
      error: "Для истории активности и персонализации помощника сначала включите персонализацию.",
    }, { status: 422 });
  }

  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("adaptive_user_preferences")
    .upsert({
      user_id: user.id,
      personalization_enabled: personalizationEnabled,
      activity_history_enabled: activityHistoryEnabled,
      assistant_personalization_enabled: assistantPersonalizationEnabled,
      consent_version: personalizationEnabled ? CONSENT_VERSION : null,
      consented_at: personalizationEnabled ? now : null,
      updated_at: now,
    }, { onConflict: "user_id" })
    .select("personalization_enabled, activity_history_enabled, assistant_personalization_enabled, consent_version, consented_at, updated_at")
    .single();

  if (error || !data) {
    console.error("[adaptive/preferences] update failed:", error?.message);
    return NextResponse.json({ error: "Не удалось сохранить настройки персонализации" }, { status: 500 });
  }

  return NextResponse.json({ data });
}
