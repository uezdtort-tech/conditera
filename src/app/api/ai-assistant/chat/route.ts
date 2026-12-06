/**
 * /api/ai-assistant/chat/route.ts — POST запрос к AI-помощнику.
 *
 * POST /api/ai-assistant/chat
 *
 * Тело запроса:
 *  {
 *    "message": "Подскажи торт для свадьбы на 50 человек",
 *    "conversation_id": "uuid-or-null",   // null = создать новый диалог
 *    "role_context": "CUSTOMER",            // в контексте какой роли (по умолчанию своя)
 *    "request_type": "chat",                // chat | forecast | recommendation | auto_reply | voice
 *    "metadata": { "orderId": "...", "productId": "..." }  // доп. контекст
 *  }
 *
 * Логика:
 *  1. Проверить аутентификацию
 *  2. Если conversation_id=null — создать новый диалог с role_context
 *  3. Вызвать AI-провайдер (z-ai-web-dev-sdk LLM)
 *  4. Сохранить ответ в ai_assistant_logs (для аудита и улучшения модели)
 *  5. Обновить ai_assistant_conversations (message_count, last_message_at)
 *  6. Вернуть ответ + conversation_id (для последующих сообщений)
 *
 * Права:
 *  POST — любой AUTHENTICATED пользователь
 *
 * Rate limit:
 *  20 запросов в минуту на пользователя (обрабатывается в middleware для /api/ai-assistant/*)
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getUserFromRequest } from "@/lib/auth";
import { getPool } from "@/lib/postgrest/pool";
import type { user_role, AIAssistantConversation, AIAssistantLog } from "@/lib/supabase/types";

export const runtime = "nodejs";
export const maxDuration = 30; // Edge Functions могут быть до 30 сек

const VALID_REQUEST_TYPES = [
  "chat",
  "forecast",
  "recommendation",
  "auto_reply",
  "voice",
  "other",
] as const;
type RequestType = (typeof VALID_REQUEST_TYPES)[number];

const ADAPTIVE_ASSISTANT_TOPICS: Array<{ key: string; pattern: RegExp }> = [
  { key: "gift_ideas", pattern: /подар|сюрприз|удивить|порадить|порадовать/i },
  { key: "important_dates", pattern: /не забыть|важная дата|годовщин|дата рождения|памятн.*дат/i },
  { key: "family_event", pattern: /родител|мам[аеуы]|пап[аеуы]|семь[яеи]|семей/i },
  { key: "celebration", pattern: /праздник|день рождения|юбиле|корпоратив|вечерин|торжеств|свадьб|коллег/i },
  { key: "event_planning", pattern: /организова|спланирова|мероприят|гост[ейя]|приглаш/i },
  { key: "budget", pattern: /бюджет|сколько потратить|уложиться в сумму|лимит расходов/i },
  { key: "pricing", pattern: /стоимост|цен[ауы]|рассчитать.*(цен|стоимост)|себестоим/i },
  { key: "delivery", pattern: /доставк|самовывоз|привезти|курьер/i },
  { key: "ingredients", pattern: /ингредиент|состав|начинк|аллерген/i },
  { key: "production", pattern: /производств|заготовк|срок изготов|загрузка цех/i },
  { key: "cake_design", pattern: /декор|оформлен.*торт|дизайн.*торт|украшени.*торт/i },
];

async function recordAdaptiveAssistantTopic(userId: string, message: string): Promise<void> {
  const topic = ADAPTIVE_ASSISTANT_TOPICS.find((item) => item.pattern.test(message));
  if (!topic) return;

  try {
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("adaptive_profiles")
      .select("personalization_enabled")
      .eq("user_id", userId)
      .maybeSingle();
    if (profileError || !profile?.personalization_enabled) return;

    const { error } = await supabaseAdmin.from("adaptive_events").insert({
      user_id: userId,
      event_type: "assistant_topic",
      context_key: topic.key,
    });
    if (error) console.warn("[adaptive/assistant-topic] signal was not saved:", error.message);
  } catch (error) {
    // Адаптивная аналитика не должна ломать или задерживать основной ответ помощника.
    console.warn("[adaptive/assistant-topic] signal tracking failed:", error instanceof Error ? error.message : "unknown");
  }
}

interface ChatRequestBody {
  message: string;
  conversation_id?: string | null;
  role_context?: user_role;
  request_type?: RequestType;
  metadata?: Record<string, unknown>;
}

interface ChatResponse {
  data: {
    conversation_id: string;
    message: string;
    request_type: RequestType;
    log_id: number;
    model_used: string;
    latency_ms: number;
  };
  meta: {
    input_tokens: number | null;
    output_tokens: number | null;
  };
}

/**
 * POST /api/ai-assistant/chat — основной чат-эндпоинт AI-помощника.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const startTime = Date.now();

  try {
    const user = await getUserFromRequest(request);
    if (!user) {
      return NextResponse.json(
        { error: "Необходима аутентификация" },
        { status: 401 }
      );
    }

    const body = await request.json() as ChatRequestBody;

    // Валидация message
    if (!body.message || typeof body.message !== "string") {
      return NextResponse.json(
        { error: "Поле «message» обязательно и должно быть строкой" },
        { status: 422 }
      );
    }
    if (body.message.length > 5000) {
      return NextResponse.json(
        { error: "message не может быть длиннее 5000 символов" },
        { status: 422 }
      );
    }

    // Валидация request_type
    const requestType: RequestType = body.request_type ?? "chat";
    if (!VALID_REQUEST_TYPES.includes(requestType)) {
      return NextResponse.json(
        { error: `request_type должен быть одним из: ${VALID_REQUEST_TYPES.join(", ")}` },
        { status: 422 }
      );
    }

    // Роль контекста должна принадлежать самому пользователю.
    const allowedRoleContexts = (Array.isArray(user.roles) ? user.roles : []) as user_role[];
    if (allowedRoleContexts.length === 0) {
      return NextResponse.json({ error: "У аккаунта не назначена роль для AI-помощника" }, { status: 403 });
    }
    if (body.role_context && !allowedRoleContexts.includes(body.role_context as user_role)) {
      return NextResponse.json({ error: "Нельзя использовать контекст чужой роли" }, { status: 403 });
    }
    let roleContext: user_role =
      (body.role_context as user_role | undefined) ??
      (allowedRoleContexts.includes("CUSTOMER") ? "CUSTOMER" : allowedRoleContexts[0]);

    // Получить или создать conversation
    let conversationId = body.conversation_id ?? null;
    if (conversationId) {
      // Проверить, что conversation принадлежит пользователю
      const { data: conv, error: convErr } = await supabaseAdmin
        .from("ai_assistant_conversations")
        .select("id, user_id, is_archived, role_context")
        .eq("id", conversationId)
        .maybeSingle();

      if (convErr || !conv) {
        return NextResponse.json(
          { error: "Диалог не найден" },
          { status: 404 }
        );
      }
      if (conv.user_id !== user.id) {
        return NextResponse.json(
          { error: "Диалог принадлежит другому пользователю" },
          { status: 403 }
        );
      }
      const storedRoleContext = conv.role_context as user_role;
      if (!allowedRoleContexts.includes(storedRoleContext)) {
        return NextResponse.json(
          { error: "Для этой роли больше нет доступа к диалогу" },
          { status: 403 }
        );
      }
      if (body.role_context && body.role_context !== storedRoleContext) {
        return NextResponse.json(
          { error: "Контекст роли диалога нельзя изменить после его создания" },
          { status: 409 }
        );
      }
      roleContext = storedRoleContext;
      if (conv.is_archived) {
        // Unarchive при новом сообщении
        await supabaseAdmin
          .from("ai_assistant_conversations")
          .update({ is_archived: false })
          .eq("id", conversationId);
      }
    } else {
      // Создать новый диалог
      const title = body.message.slice(0, 60) + (body.message.length > 60 ? "..." : "");
      const { data: newConv, error: newConvErr } = await supabaseAdmin
        .from("ai_assistant_conversations")
        .insert({
          user_id: user.id,
          role_context: roleContext,
          title,
          message_count: 0,
          last_message_at: new Date().toISOString(),
          is_archived: false,
          metadata: body.metadata ?? {},
        })
        .select("id")
        .single();

      if (newConvErr || !newConv) {
        console.error("[ai-assistant/chat] conversation create error:", newConvErr?.message);
        return NextResponse.json(
          { error: "Ошибка при создании диалога" },
          { status: 500 }
        );
      }
      conversationId = newConv.id;
    }

    // Поднять предыдущие реплики этого диалога; чужие conversation уже отсечены выше.
    const { data: previousLogs, error: historyError } = await supabaseAdmin
      .from("ai_assistant_logs")
      .select("input_text, output_text")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: false })
      .limit(4);
    if (historyError) {
      console.warn("[ai-assistant/chat] history load failed:", historyError.message);
    }
    const history = (previousLogs ?? []).reverse().flatMap((row) => [
      { role: "user" as const, content: String(row.input_text ?? "").slice(0, 2500) },
      { role: "assistant" as const, content: String(row.output_text ?? "").slice(0, 2500) },
    ]).filter((entry) => entry.content.length > 0);

    // Вызвать AI-провайдер с историей, а не как независимый одноразовый запрос.
    const aiResult = await callAiProvider(body.message, roleContext, requestType, body.metadata, history);

    // Записываем только нормализованную тему, никогда не исходный текст сообщения.
    if (!aiResult.errorCode) await recordAdaptiveAssistantTopic(user.id, body.message);

    const latencyMs = Date.now() - startTime;

    // Сохранить лог запроса/ответа
    const { data: logRecord, error: logErr } = await supabaseAdmin
      .from("ai_assistant_logs")
      .insert({
        conversation_id: conversationId,
        user_id: user.id,
        role_context: roleContext,
        request_type: requestType,
        input_text: body.message,
        output_text: aiResult.text,
        input_tokens: aiResult.inputTokens,
        output_tokens: aiResult.outputTokens,
        model_used: aiResult.model,
        latency_ms: latencyMs,
        error_code: aiResult.errorCode ?? null,
        error_message: aiResult.errorMessage ?? null,
      })
      .select("id")
      .single();

    if (logErr) {
      console.warn("[ai-assistant/chat] log save error (non-fatal):", logErr.message);
      // Не fail-ить запрос если лог не сохранился
    }

    // Атомарно прибавить входящее сообщение и ответ модели.
    try {
      await getPool().query(
        `UPDATE public.ai_assistant_conversations
         SET message_count = COALESCE(message_count, 0) + 2,
             last_message_at = now()
         WHERE id = $1::uuid`,
        [conversationId]
      );
    } catch (countError) {
      console.warn("[ai-assistant/chat] conversation counter update failed:", (countError as Error).message);
    }

    // Если был error от AI-провайдера — вернуть 502
    if (aiResult.errorCode) {
      return NextResponse.json(
        {
          data: {
            conversation_id: conversationId,
            message: aiResult.errorMessage || "AI-провайдер недоступен",
            log_id: logRecord?.id ?? 0,
            model_used: aiResult.model,
            latency_ms: latencyMs,
          },
          error: {
            code: aiResult.errorCode as string,
            message: aiResult.errorMessage,
          },
        },
        { status: 502 }
      );
    }

    const response: ChatResponse = {
      data: {
        conversation_id: conversationId!,
        message: aiResult.text as string,
        request_type: requestType,
        log_id: logRecord?.id ?? 0,
        model_used: aiResult.model,
        latency_ms: latencyMs,
      },
      meta: {
        input_tokens: aiResult.inputTokens,
        output_tokens: aiResult.outputTokens,
      },
    };

    return NextResponse.json(response);
  } catch (error: any) {
    const latencyMs = Date.now() - startTime;
    console.error("[ai-assistant/chat] unexpected:", error?.message, `(after ${latencyMs}ms)`);
    return NextResponse.json(
      { error: "Внутренняя ошибка сервера" },
      { status: 500 }
    );
  }
}

/**
 * Вызвать AI-провайдер.
 * Порядок: Ollama (self-hosted, OLLAMA_BASE_URL) → z-ai-web-dev-sdk.
 * Оба недоступны — fallback на заглушку.
 */
async function callAiProvider(
  message: string,
  roleContext: user_role,
  requestType: RequestType,
  metadata?: Record<string, unknown>,
  history: Array<{ role: "user" | "assistant"; content: string }> = []
): Promise<{
  text: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  errorCode?: string;
  errorMessage?: string;
}> {
  try {
    const { chatComplete } = await import("@/lib/llm");
    const result = await chatComplete([
      { role: "system", content: buildSystemPrompt(roleContext) },
      ...history,
      { role: "user", content: message },
    ]);
    if (result) {
      return {
        text: result.text,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      };
    }
    return {
      text: "AI-помощник временно недоступен: провайдер не настроен или не вернул ответ. Попробуйте позже либо задайте вопрос мастеру.",
      model: "unavailable",
      inputTokens: null,
      outputTokens: null,
      errorCode: "AI_PROVIDER_UNAVAILABLE",
      errorMessage: "No configured AI provider returned a response",
    };
  } catch (err: any) {
    console.warn("[ai-assistant/chat] LLM error:", err?.message);
    return {
      text: "",
      model: "fallback",
      inputTokens: null,
      outputTokens: null,
      errorCode: "AI_PROVIDER_ERROR",
      errorMessage: err?.message || "Неизвестная ошибка AI-провайдера",
    };
  }
}

/**
 * Системный промпт в зависимости от роли пользователя.
 */
function buildSystemPrompt(roleContext: user_role): string {
  const base = "Ты — AI-ассистент маркетплейса кондитерских изделий «Уездный кондитер». ";
  const rolePrompts: Partial<Record<user_role, string>> = {
    CUSTOMER: "Помогай покупателю выбрать торт, рассчитать массу и цену, объяснить процесс заказа. Будь дружелюбным и конкретным.",
    CONFECTIONER: "Помогай кондитеру с рецептами, оптимизацией времени, расчётом себестоимости и заменой ингредиентов.",
    COURIER: "Помогай курьеру с маршрутами, статусами доставки и общением с клиентами.",
    SUPPLIER: "Помогай поставщику с управлением складом, ценообразованием и тендерами.",
    ADMIN: "Помогай администратору с аналитикой, прогнозами продаж, выявлением рисков и масштабированием.",
    FRANCHISEE: "Помогай франчайзи с управлением сетью, качеством точек, централизованными закупками.",
    CORPORATE_CLIENT: "Помогай корпоративному клиенту с тендерами, бюджетными лимитами и регулярными поставками.",
  };
  return base + (rolePrompts[roleContext] || "Будь полезным для любого запроса пользователя.");
}
