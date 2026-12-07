import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { getPool } from "@/lib/postgrest/pool";

type SettlementAction = "buyer_sent" | "seller_received";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function responseStatus(events: Array<{ event_type: string }>) {
  if (events.some((event) => event.event_type === "seller_received")) return "seller_confirmed_received";
  if (events.some((event) => event.event_type === "buyer_sent")) return "buyer_marked_sent";
  return "awaiting_transfer";
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
  const { id } = await params;
  if (!UUID_PATTERN.test(id)) return NextResponse.json({ error: "Некорректный идентификатор заказа" }, { status: 400 });
  const pool = getPool();
  const result = await pool.query(
    `SELECT o.id, o.user_id::text, o.confectioner_id::text, o.total::numeric AS total, o.metadata->>'payment_method' AS payment_method
       FROM public.orders o WHERE o.id = $1::uuid LIMIT 1`,
    [id]
  );
  const order = result.rows[0] as { id: string; user_id: string; confectioner_id: string | null; total: string | number; payment_method: string | null } | undefined;
  if (!order) return NextResponse.json({ error: "Заказ не найден" }, { status: 404 });
  if (order.user_id !== user.id && order.confectioner_id !== user.id) {
    return NextResponse.json({ error: "Нет доступа к этому заказу" }, { status: 403 });
  }
  if (order.payment_method !== "sbp") return NextResponse.json({ error: "Для этого заказа не включён режим прямого расчёта" }, { status: 409 });
  const eventsResult = await pool.query(
    `SELECT event_type, actor_id::text, actor_role, amount_rub::numeric AS amount_rub,
            currency, method, created_at
       FROM public.order_settlement_events
      WHERE order_id = $1::uuid
      ORDER BY created_at ASC`,
    [id]
  );
  const events = eventsResult.rows as Array<{ event_type: string }>;
  return NextResponse.json({
    orderId: id,
    amount: Number(order.total),
    currency: "RUB",
    method: "sbp_direct",
    status: responseStatus(events),
    bankVerified: false,
    events,
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
  const { id } = await params;
  if (!UUID_PATTERN.test(id)) return NextResponse.json({ error: "Некорректный идентификатор заказа" }, { status: 400 });
  const body = await request.json().catch(() => null) as { action?: unknown } | null;
  const action = body?.action;
  if (action !== "buyer_sent" && action !== "seller_received") {
    return NextResponse.json({ error: "Недопустимое действие" }, { status: 400 });
  }

  const roles = user.roles ?? [];
  const actorRole = action === "buyer_sent" ? "CUSTOMER" : "CONFECTIONER";
  const idempotencyKey = (request.headers.get("Idempotency-Key") || `settlement:${id}:${action}`).trim();
  if (!idempotencyKey || idempotencyKey.length > 200) {
    return NextResponse.json({ error: "Некорректный Idempotency-Key" }, { status: 400 });
  }

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const orderResult = await client.query(
      `SELECT id, number, user_id::text, confectioner_id::text, total::numeric AS total, metadata->>'payment_method' AS payment_method, status::text AS status
         FROM public.orders WHERE id = $1::uuid FOR UPDATE`,
      [id]
    );
    const order = orderResult.rows[0] as {
      id: string; number: string; user_id: string; confectioner_id: string | null; total: string | number; payment_method: string | null; status: string;
    } | undefined;
    if (!order) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Заказ не найден" }, { status: 404 });
    }
    const isBuyer = action === "buyer_sent" && order.user_id === user.id && roles.includes("CUSTOMER");
    const isSeller = action === "seller_received" && order.confectioner_id === user.id && roles.includes("CONFECTIONER");
    if (!isBuyer && !isSeller) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Это действие недоступно для вашей роли в данном заказе" }, { status: 403 });
    }
    if (order.payment_method !== "sbp") {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Для этого заказа не включён режим прямого расчёта" }, { status: 409 });
    }

    const existing = await client.query(
      `SELECT id, event_type, actor_id::text, actor_role, amount_rub::numeric AS amount_rub, created_at
         FROM public.order_settlement_events
        WHERE order_id = $1::uuid AND event_type = $2
        LIMIT 1`,
      [id, action]
    );
    if (existing.rows.length > 0) {
      await client.query("COMMIT");
      return NextResponse.json({
        orderId: id,
        action,
        recorded: true,
        idempotentReplay: true,
        bankVerified: false,
        event: existing.rows[0],
      });
    }

    if (!["PENDING", "NEGOTIATING"].includes(order.status)) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Подтверждение расчёта доступно до принятия заказа кондитером", code: "SETTLEMENT_WINDOW_CLOSED" }, { status: 409 });
    }

    const inserted = await client.query(
      `INSERT INTO public.order_settlement_events
         (order_id, event_type, actor_id, actor_role, amount_rub, currency, method, idempotency_key)
       VALUES ($1::uuid, $2, $3::uuid, $4, $5::numeric, 'RUB', 'sbp_direct', $6)
       ON CONFLICT DO NOTHING
       RETURNING id, event_type, actor_id::text, actor_role, amount_rub::numeric AS amount_rub, created_at`,
      [id, action, user.id, actorRole, order.total, idempotencyKey]
    );
    let event = inserted.rows[0];
    if (!event) {
      const replay = await client.query(
        `SELECT id, event_type, actor_id::text, actor_role, amount_rub::numeric AS amount_rub, created_at
           FROM public.order_settlement_events WHERE order_id = $1::uuid AND event_type = $2`,
        [id, action]
      );
      event = replay.rows[0];
    }
    await client.query("COMMIT");
    if (inserted.rows.length > 0) {
      const recipientId = action === "buyer_sent" ? order.confectioner_id : order.user_id;
      const template = action === "buyer_sent" ? "SETTLEMENT_SENT" : "SETTLEMENT_RECEIVED";
      if (recipientId) {
        void import("@/lib/notifications").then(({ sendNotification }) =>
          sendNotification({
            userId: recipientId,
            template,
            vars: { orderNumber: order.number, amount: Number(order.total) },
            metadata: { orderId: id, settlementEventId: event.id, bankVerified: false },
            dedupKey: `settlement:${id}:${action}`,
          }).catch((notificationError) => {
            console.warn("[orders/settlement] notification failed:", notificationError);
          })
        );
      }
    }
    return NextResponse.json({
      orderId: id,
      action,
      recorded: true,
      idempotentReplay: !inserted.rows.length,
      bankVerified: false,
      event,
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[orders/settlement] failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Не удалось сохранить отметку о прямом расчёте" }, { status: 500 });
  } finally {
    client.release();
  }
}
