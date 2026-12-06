import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { chatComplete, type LlmMessage } from "@/lib/llm";
import type { user_role } from "@/lib/supabase/types";
import { openuiChatSystemPrompt } from "@/lib/openui-chat-prompt.generated";

export const runtime = "nodejs";
export const maxDuration = 60;

type IncomingMessage = {
  role?: unknown;
  content?: unknown;
};

type OpenUIRequest = {
  messages?: IncomingMessage[];
};

const ALLOWED_ROLES = new Set<user_role>([
  "CUSTOMER",
  "CONFECTIONER",
  "COURIER",
  "SUPPLIER",
  "ADMIN",
  "FRANCHISEE",
  "CORPORATE_CLIENT",
]);

function resolveRole(roles: unknown): user_role | null {
  if (!Array.isArray(roles)) return null;
  const available = roles.filter((role): role is user_role =>
    typeof role === "string" && ALLOWED_ROLES.has(role as user_role)
  );
  if (available.includes("CUSTOMER")) return "CUSTOMER";
  return available[0] ?? null;
}

function roleInstructions(role: user_role): string {
  const instructions: Partial<Record<user_role, string>> = {
    CUSTOMER: "Помогай покупателю подобрать изделие, сформулировать пожелания, сравнить варианты и подготовить параметры заказа.",
    CONFECTIONER: "Помогай кондитеру с ассортиментом, описанием изделий, производственным планированием и коммуникацией с покупателем.",
    COURIER: "Помогай с безопасной организацией доставки и коммуникацией по заказу.",
    SUPPLIER: "Помогай поставщику с ассортиментом, предложениями и планированием поставок.",
    ADMIN: "Помогай администратору анализировать процессы и формулировать управленческие решения. Не раскрывай персональные данные.",
    FRANCHISEE: "Помогай франчайзи с качеством сервиса, ассортиментом и операционными процессами.",
    CORPORATE_CLIENT: "Помогай корпоративному клиенту сформировать запрос на сладкий стол или регулярную поставку.",
  };
  return instructions[role] ?? "Помогай пользователю маркетплейса.";
}

function toText(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 4000);
  if (Array.isArray(value)) {
    return value
      .filter((part): part is { type?: string; text?: string } =>
        Boolean(part) && typeof part === "object"
      )
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text ?? "")
      .join("\n")
      .slice(0, 4000);
  }
  return "";
}

function inferAssistantTopic(message: string): string | null {
  const value = message.toLocaleLowerCase("ru-RU");
  const rules: Array<[string, RegExp]> = [
    ["cake_design", /торт|декор|украшени|фигурк|начинк|дизайн изделия/],
    ["gift_ideas", /подар|сюрприз|удивить|порадовать/],
    ["important_dates", /не забыть|важная дата|годовщин|дата рождения|памятн.*дат/],
    ["family_event", /родител|мам[аеуы]|пап[аеуы]|семь[яеи]|семей/],
    ["celebration", /праздник|день рождения|юбиле|корпоратив|вечерин|торжеств|свадьб|коллег/],
    ["event_planning", /организова|спланирова|мероприят|гост[ейя]|приглаш|сладкий стол/],
    ["budget", /бюджет|сколько стоит|стоимость праздника|эконом|цена заказа/],
    ["delivery", /доставк|самовывоз|курьер|привезти|адрес получения/],
    ["ingredients", /ингредиент|сырь[её]|закупк|мук[аи]|шоколад|сливк/],
    ["production", /производств|срок изготов|загрузка|заказов на дату|график работы/],
    ["pricing", /себестоим|наценк|маржин|рассчитать цену|калькулятор цены/],
  ];
  return rules.find(([, pattern]) => pattern.test(value))?.[0] ?? null;
}

function openAiStream(text: string, model: string): Response {
  const encoder = new TextEncoder();
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const chunks = [
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  ];

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

/**
 * OpenUI pilot transport. It accepts only the current authenticated user's
 * chat messages and returns OpenAI-compatible SSE for the OpenUI renderer.
 * No generated UI action is allowed to create orders or initiate payments.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const user = await getUserFromRequest(request);
  if (!user) {
    return NextResponse.json({ error: "Необходима аутентификация" }, { status: 401 });
  }

  let body: OpenUIRequest;
  try {
    body = await request.json() as OpenUIRequest;
  } catch {
    return NextResponse.json({ error: "Некорректный JSON запроса" }, { status: 400 });
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 20) {
    return NextResponse.json({ error: "Ожидается от 1 до 20 сообщений диалога" }, { status: 422 });
  }

  const role = resolveRole(user.roles);
  if (!role) {
    return NextResponse.json({ error: "У аккаунта не назначена поддерживаемая роль" }, { status: 403 });
  }

  const messages: LlmMessage[] = body.messages
    .slice(-12)
    .flatMap((message): LlmMessage[] => {
      if (message.role !== "user" && message.role !== "assistant") return [];
      const content = toText(message.content);
      return content ? [{ role: message.role, content }] : [];
    });

  if (messages.length === 0 || messages[messages.length - 1]?.role !== "user") {
    return NextResponse.json({ error: "Последнее сообщение должно быть текстом пользователя" }, { status: 422 });
  }

  const totalLength = messages.reduce((sum, message) => sum + message.content.length, 0);
  if (totalLength > 16000) {
    return NextResponse.json({ error: "Слишком длинная история диалога" }, { status: 413 });
  }

  const lastUserMessage = [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
  const inferredTopic = inferAssistantTopic(lastUserMessage);
  if (inferredTopic) {
    try {
      const { data: adaptiveProfile } = await supabaseAdmin
        .from("adaptive_profiles")
        .select("personalization_enabled")
        .eq("user_id", user.id)
        .maybeSingle();
      if (adaptiveProfile?.personalization_enabled) {
        const since = new Date(Date.now() - 15 * 60_000).toISOString();
        const { count } = await supabaseAdmin
          .from("adaptive_events")
          .select("id", { count: "exact", head: true })
          .eq("user_id", user.id)
          .gte("created_at", since);
        if ((count ?? 0) < 30) {
          await supabaseAdmin.from("adaptive_events").insert({
            user_id: user.id,
            event_type: "assistant_topic",
            context_key: inferredTopic,
          });
        }
      }
    } catch (signalError) {
      // Personalization is optional: analytics failure must never block the assistant.
      console.warn("[ai-assistant/openui] adaptive signal was not recorded:", signalError);
    }
  }

  try {
    const systemPrompt = [
      openuiChatSystemPrompt,
      "Ты — интерактивный помощник маркетплейса «Уездный кондитер». Отвечай на русском языке.",
      roleInstructions(role),
      "Строй интерфейс только из компонентов OpenUI Lang, разрешённых библиотекой выше. Предпочитай карточки, списки, уточняющие формы и follow-up действия, когда они помогают решить задачу.",
      "Не выдумывай товары, наличие, адреса, отзывы, цены, сроки, статусы заказов и результаты проверок. В этом пилоте нет доступа к каталогу и реальным данным пользователя: прямо обозначай, когда нужна проверка в Conditera.",
      "Не утверждай, что заказ создан, согласован, оплачен, отменён или передан. Не создавай ссылки на оплату. Не проси пароли, коды подтверждения, платёжные данные или секреты.",
      "Сгенерированные элементы интерфейса — только представление и сбор пожеланий. Они не имеют полномочий менять заказы, обращаться к платежам или обходить серверные проверки.",
    ].join("\n\n");

    const result = await chatComplete([
      { role: "system", content: systemPrompt },
      ...messages,
    ]);

    if (!result?.text) {
      return NextResponse.json(
        { error: "ИИ-провайдер временно недоступен. Проверьте конфигурацию Ollama или резервного провайдера." },
        { status: 503 }
      );
    }

    return openAiStream(result.text, result.model);
  } catch (error) {
    console.error("[ai-assistant/openui] generation failed:", error);
    return NextResponse.json({ error: "Не удалось сформировать интерактивный ответ" }, { status: 502 });
  }
}
