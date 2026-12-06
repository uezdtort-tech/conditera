/**
 * POST /api/npd/verify
 * Проверка статуса самозанятого через бесплатный публичный API ФНС.
 * Body: { inn: string }
 */
import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { checkNpdStatus, isValidNpdInn, FnsNpdError } from "@/lib/fns-npd";

export const runtime = "nodejs";
export const maxDuration = 70;

export async function POST(req: NextRequest) {
  try {
    const user = await getUserFromRequest(req);
    if (!user) {
      return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
    }

    const userLimit = await rateLimit({ key: `npd-verify:user:${user.userId}`, limit: 5, windowMs: 60_000 });
    if (!userLimit.success) {
      return NextResponse.json(
        { error: "Слишком много проверок. Попробуйте позже." },
        { status: 429, headers: { "Retry-After": String(userLimit.retryAfterSec) } },
      );
    }

    const body = await req.json().catch(() => null) as { inn?: unknown } | null;
    const inn = typeof body?.inn === "string" ? body.inn.replace(/\s+/g, "") : "";
    if (!isValidNpdInn(inn)) {
      return NextResponse.json({ error: "Укажите ИНН физического лица или ИП из 12 цифр." }, { status: 400 });
    }

    const requestDate = new Date().toISOString().slice(0, 10);
    const cacheSince = new Date(Date.now() - 60 * 60_000).toISOString();

    // Кэш на час снижает расход общего лимита ФНС при повторных проверках одного ИНН.
    const { data: cached, error: cacheError } = await supabaseAdmin
      .from("npd_status_checks")
      .select("status, message, checked_at")
      .eq("inn", inn)
      .eq("request_date", requestDate)
      .gte("checked_at", cacheSince)
      .order("checked_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (cacheError) {
      console.warn("[fns-npd] cache lookup unavailable:", cacheError.message);
    } else if (cached && typeof cached.status === "boolean") {
      return NextResponse.json({
        success: true,
        source: "ФНС",
        cached: true,
        inn,
        requestDate,
        status: cached.status,
        message: cached.message || (cached.status ? "Статус НПД подтверждён ФНС." : "ФНС не подтвердила статус НПД."),
        checkedAt: cached.checked_at,
      });
    }

    // Ограничение ФНС — максимум 2 запроса в минуту с одного исходящего IP.
    // Ключ общий для всех пользователей данного экземпляра приложения.
    const providerLimit = await rateLimit({ key: "fns-npd:provider-outbound", limit: 2, windowMs: 60_000 });
    if (!providerLimit.success) {
      return NextResponse.json(
        { error: "Лимит обращений к ФНС на эту минуту исчерпан. Повторите проверку чуть позже." },
        { status: 429, headers: { "Retry-After": String(providerLimit.retryAfterSec) } },
      );
    }

    const result = await checkNpdStatus(inn, requestDate);
    const { error: insertError } = await supabaseAdmin.from("npd_status_checks").insert({
      user_id: user.userId,
      inn: result.inn,
      request_date: result.requestDate,
      status: result.status,
      message: result.message,
      checked_at: result.checkedAt,
    });
    if (insertError) {
      // Проверка ФНС остаётся действительной даже при временной недоступности таблицы аудита.
      console.warn("[fns-npd] audit insert unavailable:", insertError.message);
    }

    return NextResponse.json({ ...result, source: "ФНС", cached: false });
  } catch (error) {
    if (error instanceof FnsNpdError) {
      const status = error.kind === "invalid" ? 400 : 502;
      return NextResponse.json({ error: error.message, provider: "ФНС" }, { status });
    }
    console.error("POST /api/npd/verify error:", error instanceof Error ? error.message : "unknown");
    return NextResponse.json({ error: "Внутренняя ошибка сервера" }, { status: 500 });
  }
}
