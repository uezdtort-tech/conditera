/**
 * GET /api/orders — список заказов покупателя и назначенного кондитера.
 * POST /api/orders — отключённый legacy-маршрут. Новые заказы создаются
 * только через /api/checkout с серверной проверкой цены и идемпотентностью.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getUserFromRequest } from "@/lib/auth";
import { getPool } from "@/lib/postgrest/pool";
import { handleRouteError } from "@/lib/http-helpers";

export const runtime = "nodejs";

/**
 * GET /api/orders — список заказов текущего пользователя.
 * Поддерживает фильтр ?status=PENDING|CONFIRMED|...
 *
 * Локальный runtime: embed confectioner:confectioners(...) убран — между
 * orders и confectioners нет FK (и в 0017 camelCase-колонки). Информация о
 * кондитере дозагружается вторым простым запросом (safe enrich, см. ниже).
 * CONFECTIONER/ADMIN видят также заказы, назначенные им (confectioner_id).
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = await getUserFromRequest(request);
    if (!user) {
      return NextResponse.json(
        { error: "Не авторизован" },
        { status: 401 }
      );
    }
    const { searchParams } = new URL(request.url);
    const status = searchParams.get("status");

    const roles = (user.roles as string[]) || [];
    const isPerformer =
      roles.includes("CONFECTIONER") ||
      roles.includes("ADMIN") ||
      roles.includes("SUPER_ADMIN");

    let query = supabaseAdmin
      .from("orders")
      .select(
        `
        id, number, status, total, delivery_address, delivery_date,
        delivery_time_window, delivery_cost, payment_status,
        notes, metadata, confectioner_id, user_id, created_at
      `
      );

    if (isPerformer) {
      // Свои заказы как покупателя + назначенные как кондитеру
      query = query.or(
        `user_id.eq.${user.userId},confectioner_id.eq.${user.userId}`
      );
    } else {
      query = query.eq("user_id", user.userId);
    }

    query = query.order("created_at", { ascending: false });

    if (status) {
      query = query.eq("status", status);
    }

    const { data: orders, error } = await query;

    if (error) {
      console.error("[orders] GET query error:", error.message);
      return NextResponse.json(
        { error: "Database query failed", details: error.message },
        { status: 500 }
      );
    }

    // Получить items для каждого заказа (отдельный запрос для производительности)
    const orderIds = (orders || []).map((o: any) => o.id);
    let itemsByOrder = new Map<string, any[]>();
    if (orderIds.length > 0) {
      // checkout пишет product_title/product_image/unit_price, /api/orders POST —
      // title/image/price; берём оба набора и сводим (колонки-дубли в 0017).
      const { data: items } = await supabaseAdmin
        .from("order_items")
        .select(
          "id, order_id, product_id, product_title, product_image, unit_price, quantity, selected_attributes, total"
        )
        .in("order_id", orderIds);
      for (const raw of items || []) {
        const item = {
          ...raw,
          title: raw.product_title || null,
          image: raw.product_image || null,
          price: Number(raw.unit_price ?? 0),
          customization: raw.selected_attributes ?? null,
        };
        const arr = itemsByOrder.get(item.order_id) || [];
        arr.push(item);
        itemsByOrder.set(item.order_id, arr);
      }
    }

    // Состояние прямого расчёта — только отметки участников, не банковские данные.
    const settlementByOrder = new Map<string, "awaiting_transfer" | "buyer_marked_sent" | "seller_confirmed_received">();
    if (orderIds.length > 0) {
      const settlementEvents = await getPool().query<{ order_id: string; event_type: string }>(
        `SELECT order_id::text, event_type
           FROM public.order_settlement_events
          WHERE order_id = ANY($1::uuid[])`,
        [orderIds]
      );
      const eventsByOrder = new Map<string, string[]>();
      for (const event of settlementEvents.rows) {
        const list = eventsByOrder.get(event.order_id) || [];
        list.push(event.event_type);
        eventsByOrder.set(event.order_id, list);
      }
      for (const orderId of orderIds) {
        const events = eventsByOrder.get(orderId) || [];
        settlementByOrder.set(
          orderId,
          events.includes("seller_received")
            ? "seller_confirmed_received"
            : events.includes("buyer_sent")
              ? "buyer_marked_sent"
              : "awaiting_transfer"
        );
      }
    }

    // Safe enrich: инфо о кондитере вторым запросом (без FK/embed).
    // confectioners.id — text ('c0'), orders.confectioner_id — uuid пользователя,
    // поэтому маппинг по "userId"; фолбэк — по id. Ошибка обогащения не роняет список.
    const confIds = Array.from(
      new Set(
        (orders || [])
          .map((o: any) => o.confectioner_id)
          .filter((v: unknown): v is string => typeof v === "string" && v.length > 0)
      )
    );
    const confByKey = new Map<string, { business_name: string | null; avatar: string | null }>();
    if (confIds.length > 0) {
      let rows: any[] | null = null;
      try {
        const byUser = await supabaseAdmin
          .from("confectioners")
          .select("userId, businessName, avatar")
          .in("userId", confIds);
        if (!byUser.error) rows = (byUser.data as any[]) || null;
      } catch {
        rows = null;
      }
      if (!rows) {
        // Фолбэк: старые сиды, где orders.confectioner_id совпадает с confectioners.id
        try {
          const byId = await supabaseAdmin
            .from("confectioners")
            .select("id, businessName, avatar")
            .in("id", confIds);
          if (!byId.error) rows = (byId.data as any[]) || null;
        } catch {
          rows = null;
        }
      }
      for (const r of rows || []) {
        const info = {
          business_name: (r.businessName as string) || null,
          avatar: (r.avatar as string) || null,
        };
        if (r.userId) confByKey.set(r.userId, info);
        if (r.id) confByKey.set(r.id, info);
      }
    }

    // Этап 10 §A3: имя покупателя для кондитерского скоупа (раньше UI показывал
    // пустую строку — contact через чат не очевиден). Отдаём только имя профиля,
    // без email/телефона — в пределах допустимой информации о покупателе.
    // Safe enrich: ошибка не роняет список.
    const customerIds = Array.from(
      new Set(
        (orders || [])
          .map((o: any) => o.user_id)
          .filter((v: unknown): v is string => typeof v === "string" && v.length > 0)
      )
    );
    const customerNames = new Map<string, string>();
    if (customerIds.length > 0) {
      try {
        const { data: profiles } = await supabaseAdmin
          .from("profiles")
          .select("id, name")
          .in("id", customerIds);
        for (const p of profiles || []) {
          customerNames.set((p as any).id, ((p as any).name as string) || "");
        }
      } catch {
        // фолбэк ниже оставит пустую строку — список заказов не блокируем
      }
    }

    const result = (orders || []).map((o: any) => {
      const { metadata, ...safeOrder } = o;
      return {
        ...safeOrder,
        payment_method:
          typeof metadata?.payment_method === "string" ? metadata.payment_method : null,
        delivery_time: o.delivery_time_window ?? null,
        comment: o.notes ?? null,
        confectioner: o.confectioner_id ? confByKey.get(o.confectioner_id) || null : null,
        customer_name: customerNames.get(o.user_id) || "",
        settlement_status: settlementByOrder.get(o.id) || "awaiting_transfer",
        settlement_bank_verified: false,
        items: itemsByOrder.get(o.id) || [],
      };
    });

    return NextResponse.json({ orders: result });
  } catch (error: any) {
    // Z-v19 §6 fix: регистрация 5xx в app_error_events (было только console.error)
    console.error("GET /api/orders error:", error?.message);
    return handleRouteError(error, { route: "/api/orders", component: "orders" });
  }
}

/**
 * POST /api/orders — legacy endpoint, disabled; new orders must use idempotent /api/checkout.
 *
 * Тело запроса:
 *  {
 *    "items": [{ "productId": "...", "quantity": 2, "customization": {...} }, ...],
 *    "deliveryAddress": "г. Москва, ...",
 *    "deliveryDate": "2026-09-15",
 *    "deliveryTime": "10:00-12:00",
 *    "deliveryCost": 350,
 *    "paymentMethod": "card",
 *    "comment": "Позвонить за час",
 *    "promoCode": "DISCOUNT10",
 *    "bonusPointsToRedeem": 100,
 *    "isCorporate": false
 *  }
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) {
    return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
  }

  return NextResponse.json(
    {
      error: "Устаревший способ создания заказа отключён. Используйте основное оформление с серверной проверкой согласованной цены и прямым расчётом между покупателем и кондитером.",
      code: "CHECKOUT_REQUIRED",
    },
    { status: 409 }
  );
}
