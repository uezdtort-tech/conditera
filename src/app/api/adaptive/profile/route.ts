import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const runtime = "nodejs";

type Role = "CUSTOMER" | "CONFECTIONER" | "STUDIO" | "SUPPLIER" | "COURIER" | "CORPORATE_CLIENT";

const WIDGETS: Record<string, { title: string; description: string; roles: Role[]; href?: string }> = {
  cake_builder: { title: "Конструктор торта", description: "Собирайте идею торта и сохраняйте варианты декора.", roles: ["CUSTOMER"] },
  event_planner: { title: "Планировщик праздника", description: "Собирайте пожелания, даты и задачи подготовки.", roles: ["CUSTOMER", "CORPORATE_CLIENT"], href: "/moments" },
  budget_planner: { title: "Планирование бюджета", description: "Сравнивайте варианты и держите расходы под контролем.", roles: ["CUSTOMER", "CORPORATE_CLIENT"] },
  cost_calculator: { title: "Калькулятор себестоимости", description: "Быстрее рассчитывайте себестоимость и цену изделий.", roles: ["CONFECTIONER", "STUDIO"] },
  production_calendar: { title: "Производственный календарь", description: "Собирайте производственные задачи и сроки в одном месте.", roles: ["CONFECTIONER", "STUDIO"] },
  inventory_planner: { title: "Учёт ингредиентов", description: "Планируйте ингредиенты и закупки для производства.", roles: ["CONFECTIONER", "STUDIO"] },
  demand_insights: { title: "Интерес покупателей", description: "Изучайте агрегированные сигналы спроса по вашим изделиям.", roles: ["CONFECTIONER", "STUDIO", "SUPPLIER"] },
};

const SIGNALS: Record<string, { widget: string; eventType: string; contextKey: string; minCount: number }> = {
  catalog_cakes: { widget: "cake_builder", eventType: "catalog_search", contextKey: "cakes", minCount: 3 },
  cake_design: { widget: "cake_builder", eventType: "assistant_topic", contextKey: "cake_design", minCount: 2 },
  event_planning: { widget: "event_planner", eventType: "assistant_topic", contextKey: "event_planning", minCount: 2 },
  gift_ideas: { widget: "event_planner", eventType: "assistant_topic", contextKey: "gift_ideas", minCount: 2 },
  important_dates: { widget: "event_planner", eventType: "assistant_topic", contextKey: "important_dates", minCount: 2 },
  family_event: { widget: "event_planner", eventType: "assistant_topic", contextKey: "family_event", minCount: 2 },
  celebration: { widget: "event_planner", eventType: "assistant_topic", contextKey: "celebration", minCount: 2 },
  budget: { widget: "budget_planner", eventType: "assistant_topic", contextKey: "budget", minCount: 2 },
  pricing: { widget: "cost_calculator", eventType: "assistant_topic", contextKey: "pricing", minCount: 2 },
  production: { widget: "production_calendar", eventType: "assistant_topic", contextKey: "production", minCount: 2 },
  ingredients: { widget: "inventory_planner", eventType: "assistant_topic", contextKey: "ingredients", minCount: 2 },
};

function roleFor(roles: string[], requested?: unknown): Role | null {
  if (typeof requested === "string" && roles.includes(requested) && requested in { CUSTOMER: true, CONFECTIONER: true, STUDIO: true, SUPPLIER: true, COURIER: true, CORPORATE_CLIENT: true }) return requested as Role;
  const priority: Role[] = ["CUSTOMER", "CONFECTIONER", "STUDIO", "CORPORATE_CLIENT", "SUPPLIER", "COURIER"];
  return priority.find((role) => roles.includes(role)) ?? null;
}

function suggestionsFor(role: Role, events: Array<{ event_type: string; context_key: string }>, installed: string[]) {
  const counts = new Map<string, number>();
  for (const event of events) {
    const key = `${event.event_type}:${event.context_key}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  // Несколько разных интересов могут вести к одному инструменту.
  // Показываем одну рекомендацию на инструмент — с наиболее частым сигналом.
  const candidates = Object.entries(SIGNALS)
    .map(([reason, signal]) => ({
      reason,
      signal,
      count: counts.get(`${signal.eventType}:${signal.contextKey}`) ?? 0,
    }))
    .filter(({ signal, count }) => count >= signal.minCount)
    .sort((a, b) => b.count - a.count);

  const selected = new Map<string, { key: string; reason: string; title: string; description: string; roles: Role[] }>();
  for (const candidate of candidates) {
    const widget = WIDGETS[candidate.signal.widget];
    if (!widget || !widget.roles.includes(role) || installed.includes(candidate.signal.widget)) continue;
    if (!selected.has(candidate.signal.widget)) {
      selected.set(candidate.signal.widget, {
        key: candidate.signal.widget,
        reason: candidate.reason,
        ...widget,
      });
    }
  }
  return [...selected.values()];
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Необходима авторизация" }, { status: 401 });
  const role = roleFor(user.roles, request.nextUrl.searchParams.get("role"));
  if (!role) return NextResponse.json({ error: "Для этой роли адаптивное пространство пока недоступно" }, { status: 403 });

  const { error: seedError } = await supabaseAdmin
    .from("adaptive_profiles")
    .upsert({ user_id: user.id }, { onConflict: "user_id", ignoreDuplicates: true });
  if (seedError) {
    console.error("[adaptive/profile] seed failed:", seedError.message);
    return NextResponse.json({ error: "Не удалось загрузить адаптивный профиль" }, { status: 500 });
  }

  const [{ data: profile, error: profileError }, { data: events, error: eventsError }] = await Promise.all([
    supabaseAdmin.from("adaptive_profiles").select("personalization_enabled, workspace_widgets, dismissed_widgets, updated_at").eq("user_id", user.id).single(),
    supabaseAdmin.from("adaptive_events").select("event_type, context_key").eq("user_id", user.id).gte("created_at", new Date(Date.now() - 30 * 86400000).toISOString()).limit(200),
  ]);
  if (profileError || eventsError || !profile) {
    console.error("[adaptive/profile] read failed:", profileError?.message, eventsError?.message);
    return NextResponse.json({ error: "Не удалось прочитать адаптивный профиль" }, { status: 500 });
  }

  const installed = Array.isArray(profile.workspace_widgets) ? profile.workspace_widgets.filter((key: unknown): key is string => typeof key === "string" && Boolean(WIDGETS[key])) : [];
  const widgets = installed.map((key: string) => ({ key, ...WIDGETS[key] }));
  const dismissed = Array.isArray(profile.dismissed_widgets) ? profile.dismissed_widgets.filter((key: unknown): key is string => typeof key === "string") : [];
  const suggestions = profile.personalization_enabled
    ? suggestionsFor(role, events ?? [], installed).filter((item) => !dismissed.includes(item.key))
    : [];
  return NextResponse.json({
    profile: { personalizationEnabled: profile.personalization_enabled, widgets, updatedAt: profile.updated_at },
    suggestions,
    signals: { trackedInLast30Days: (events ?? []).length },
  });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Необходима авторизация" }, { status: 401 });
  const body = await request.json().catch(() => null) as { action?: unknown; widget?: unknown; widgets?: unknown; role?: unknown } | null;
  if (!body || typeof body.action !== "string") return NextResponse.json({ error: "Некорректный запрос" }, { status: 400 });
  const role = roleFor(user.roles, body.role);
  if (!role) return NextResponse.json({ error: "Для этой роли адаптивное пространство пока недоступно" }, { status: 403 });

  if (body.action === "enable" || body.action === "disable") {
    const { error } = await supabaseAdmin.from("adaptive_profiles").upsert({
      user_id: user.id,
      personalization_enabled: body.action === "enable",
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id" });
    if (error) return NextResponse.json({ error: "Не удалось сохранить настройку персонализации" }, { status: 500 });
  } else if (body.action === "clear_history") {
    const { error } = await supabaseAdmin.from("adaptive_events").delete().eq("user_id", user.id);
    if (error) return NextResponse.json({ error: "Не удалось удалить историю интересов" }, { status: 500 });
  } else if (body.action === "dismiss_suggestion") {
    if (typeof body.widget !== "string" || !WIDGETS[body.widget] || !WIDGETS[body.widget].roles.includes(role)) {
      return NextResponse.json({ error: "Недопустимый компонент для этой роли" }, { status: 400 });
    }
    const { data: current, error: readError } = await supabaseAdmin
      .from("adaptive_profiles")
      .select("dismissed_widgets")
      .eq("user_id", user.id)
      .maybeSingle();
    if (readError) return NextResponse.json({ error: "Не удалось прочитать настройки предложений" }, { status: 500 });
    const dismissed = Array.isArray(current?.dismissed_widgets)
      ? current.dismissed_widgets.filter((key: unknown): key is string => typeof key === "string")
      : [];
    if (!dismissed.includes(body.widget)) dismissed.push(body.widget);
    const { error } = await supabaseAdmin.from("adaptive_profiles").upsert({
      user_id: user.id,
      dismissed_widgets: dismissed.slice(-30),
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id" });
    if (error) return NextResponse.json({ error: "Не удалось скрыть предложение" }, { status: 500 });
  } else if (body.action === "accept_suggestion" || body.action === "remove_widget") {
    if (typeof body.widget !== "string" || !WIDGETS[body.widget] || !WIDGETS[body.widget].roles.includes(role)) {
      return NextResponse.json({ error: "Недопустимый компонент для этой роли" }, { status: 400 });
    }
    const { data: current, error: readError } = await supabaseAdmin.from("adaptive_profiles").select("workspace_widgets").eq("user_id", user.id).maybeSingle();
    if (readError) return NextResponse.json({ error: "Не удалось прочитать рабочее пространство" }, { status: 500 });
    const currentWidgets = Array.isArray(current?.workspace_widgets) ? current.workspace_widgets.filter((key: unknown): key is string => typeof key === "string" && Boolean(WIDGETS[key]) && WIDGETS[key].roles.includes(role)) : [];
    const nextWidgets = body.action === "accept_suggestion"
      ? [...currentWidgets.filter((key) => key !== body.widget), body.widget]
      : currentWidgets.filter((key) => key !== body.widget);
    const { error } = await supabaseAdmin.from("adaptive_profiles").upsert({
      user_id: user.id,
      workspace_widgets: nextWidgets,
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id" });
    if (error) return NextResponse.json({ error: "Не удалось обновить рабочее пространство" }, { status: 500 });
  } else if (body.action === "reorder") {
    if (!Array.isArray(body.widgets) || body.widgets.length > 12 || !body.widgets.every((key) => typeof key === "string" && Boolean(WIDGETS[key]) && WIDGETS[key].roles.includes(role))) {
      return NextResponse.json({ error: "Некорректный порядок компонентов" }, { status: 400 });
    }
    const unique = [...new Set(body.widgets as string[])];
    const { error } = await supabaseAdmin.from("adaptive_profiles").upsert({
      user_id: user.id,
      workspace_widgets: unique,
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id" });
    if (error) return NextResponse.json({ error: "Не удалось сохранить порядок компонентов" }, { status: 500 });
  } else {
    return NextResponse.json({ error: "Неизвестное действие" }, { status: 400 });
  }

  request.nextUrl.searchParams.set("role", role);
  return GET(request);
}
