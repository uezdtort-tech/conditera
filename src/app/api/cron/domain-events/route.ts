/**
 * POST /api/cron/domain-events
 * Leased at-least-once delivery of committed PostgreSQL domain events to n8n.
 * Business decisions stay in PostgreSQL/application code; n8n receives facts only.
 */
import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getPool } from "@/lib/postgrest/pool";
import { verifyCronSecret, cronUnauthorized } from "@/lib/cron-auth";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { sendNotification } from "@/lib/notifications";

export const runtime = "nodejs";
export const maxDuration = 60;

type DomainEvent = {
  id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  attempts: number;
};

const MAX_BATCH = 50;
const EVENT_NAME = /^[a-z][a-z0-9_.-]{1,119}$/;

export async function POST(request: NextRequest): Promise<Response> {
  if (!verifyCronSecret(request)) return cronUnauthorized();

  const base = (process.env.N8N_WEBHOOK_BASE_URL || "").trim().replace(/\/+$/, "");
  const secret = (process.env.N8N_WEBHOOK_SECRET || "").trim();
  if (!base || !secret) {
    return NextResponse.json(
      { error: "N8N delivery is not configured; no events were claimed", code: "N8N_NOT_CONFIGURED" },
      { status: 503 }
    );
  }

  const body = await request.json().catch(() => ({})) as { limit?: unknown };
  const limit = typeof body.limit === "number" && Number.isInteger(body.limit)
    ? Math.max(1, Math.min(MAX_BATCH, body.limit))
    : MAX_BATCH;
  const worker = `conditera-web:${randomUUID()}`;
  const db = getPool();

  let events: DomainEvent[];
  try {
    const claimed = await db.query(
      "SELECT * FROM private.claim_domain_events($1, $2)",
      [worker, limit]
    );
    events = claimed.rows as DomainEvent[];
  } catch (error) {
    console.error("[cron/domain-events] claim failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Event queue unavailable" }, { status: 503 });
  }

  let delivered = 0;
  let retried = 0;
  let dead = 0;
  for (const event of events) {
    if (!EVENT_NAME.test(event.event_type)) {
      await finish(db, event.id, worker, false, "Invalid event type");
      retried++;
      continue;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      // App-owned side effects are executed here, before optional external
      // orchestration. PostgreSQL remains the authority for every decision.
      await processApplicationEvent(event);

      const response = await fetch(`${base}/conditera-${event.event_type}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-N8N-Secret": secret,
          "Idempotency-Key": event.idempotency_key,
          "X-Conditera-Event-Id": event.id,
        },
        body: JSON.stringify({
          id: event.id,
          type: event.event_type,
          aggregate: { type: event.aggregate_type, id: event.aggregate_id },
          payload: event.payload,
          occurredAt: new Date().toISOString(),
          source: "conditera",
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`n8n webhook returned HTTP ${response.status}`);
      await finish(db, event.id, worker, true);
      delivered++;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1800);
      const isDead = Number(event.attempts) >= 12;
      await finish(db, event.id, worker, false, message);
      if (isDead) dead++; else retried++;
    } finally {
      clearTimeout(timeout);
    }
  }

  return NextResponse.json({
    success: true,
    claimed: events.length,
    delivered,
    retryScheduled: retried,
    deadLettered: dead,
  }, { headers: { "Cache-Control": "no-store" } });
}

async function processApplicationEvent(event: DomainEvent): Promise<void> {
  if (event.event_type === "order.payment_status_changed") {
    const orderId = typeof event.payload.orderId === "string"
      ? event.payload.orderId
      : event.aggregate_id;
    const { data: order, error } = await supabaseAdmin
      .from("orders")
      .select("id,number,user_id,customer_id,confectioner_id,total")
      .eq("id", orderId)
      .maybeSingle();
    if (error) throw new Error(`Payment event order lookup failed: ${error.message}`);
    if (!order) throw new Error("Payment event references a missing order");

    const paymentStatus = typeof event.payload.paymentStatus === "string"
      ? event.payload.paymentStatus
      : event.payload.status;
    const orderNumber = String(order.number || order.id.slice(0, 8));
    const amount = Number(order.total || event.payload.amount || 0);

    if (paymentStatus === "escrow" || paymentStatus === "succeeded" || paymentStatus === "released") {
      const recipients = [
        { userId: order.user_id || order.customer_id, dedupKey: `order-paid:${order.id}` },
        { userId: order.confectioner_id, dedupKey: `order-paid-cf:${order.id}` },
      ];
      for (const recipient of recipients) {
        if (!recipient.userId) continue;
        await sendNotification({
          userId: recipient.userId,
          template: "PAYMENT_SUCCEEDED",
          vars: { amount, orderNumber },
          metadata: { orderId: order.id, domainEventId: event.id },
          dedupKey: recipient.dedupKey,
        });
      }
    } else if (paymentStatus === "failed") {
      const userId = order.user_id || order.customer_id;
      if (userId) {
        await sendNotification({
          userId,
          template: "PAYMENT_FAILED",
          vars: { orderNumber },
          metadata: { orderId: order.id, domainEventId: event.id },
          dedupKey: `payment-failed:${order.id}`,
        });
      }
    }
    return;
  }

  if (event.event_type === "order.status_changed") {
    const orderId = typeof event.payload.orderId === "string"
      ? event.payload.orderId
      : event.aggregate_id;
    const { data: order, error } = await supabaseAdmin
      .from("orders")
      .select("id,number,user_id,confectioner_id,status,delivery_type")
      .eq("id", orderId)
      .maybeSingle();
    if (error) throw new Error(`Order lookup failed: ${error.message}`);
    if (!order) throw new Error("Order event references a missing order");

    const templateByStatus: Record<string, "ORDER_CONFIRMED" | "ORDER_IN_PRODUCTION" | "ORDER_READY" | "ORDER_OUT_FOR_DELIVERY" | "ORDER_DELIVERED" | "ORDER_RECEIVED" | "ORDER_CANCELLED"> = {
      CONFIRMED: "ORDER_CONFIRMED",
      PREPARING: "ORDER_IN_PRODUCTION",
      READY: "ORDER_READY",
      IN_DELIVERY: "ORDER_OUT_FOR_DELIVERY",
      DELIVERED: "ORDER_DELIVERED",
      COMPLETED: "ORDER_RECEIVED",
      CANCELLED: "ORDER_CANCELLED",
    };
    const eventStatus = typeof event.payload.status === "string" ? event.payload.status : order.status;
    const template = templateByStatus[eventStatus];
    if (!template) return;

    const recipients = [order.user_id, order.confectioner_id].filter(
      (userId): userId is string => typeof userId === "string" && userId.length > 0
    );
    for (const userId of [...new Set(recipients)]) {
      await sendNotification({
        userId,
        template,
        vars: {
          orderNumber: String(order.number || order.id.slice(0, 8)),
          pickupOrDelivery: order.delivery_type === "pickup" || order.delivery_type === "self_pickup" ? "pickup" : "delivery",
        },
        metadata: { orderId: order.id, domainEventId: event.id },
        dedupKey: `order-status:${event.id}:${userId}`,
      });
    }
    return;
  }

  if (event.event_type !== "inventory.movement_recorded") return;

  const itemId = typeof event.payload.itemId === "string" ? event.payload.itemId : null;
  if (!itemId) throw new Error("Inventory event has no itemId");

  const { data: item, error } = await supabaseAdmin
    .from("inventory_items")
    .select("id,owner_id,name,quantity,unit,min_quantity,is_active")
    .eq("id", itemId)
    .maybeSingle();

  if (error) throw new Error(`Inventory item lookup failed: ${error.message}`);
  if (!item || !item.is_active || !item.owner_id) return;

  const quantity = Number(item.quantity);
  const minQuantity = Number(item.min_quantity);
  if (!Number.isFinite(quantity) || !Number.isFinite(minQuantity) || quantity > minQuantity) return;

  await sendNotification({
    userId: item.owner_id,
    template: "INVENTORY_LOW_STOCK",
    vars: {
      itemName: item.name,
      quantity,
      minQuantity,
      unit: item.unit || "ед.",
    },
    metadata: {
      inventoryItemId: item.id,
      movementId: event.payload.recordId,
      orderId: event.payload.orderId,
    },
    dedupKey: `inventory-low:${item.id}:${event.id}`,
  });
}

async function finish(
  db: ReturnType<typeof getPool>,
  eventId: string,
  worker: string,
  success: boolean,
  error?: string
): Promise<void> {
  const result = await db.query(
    "SELECT private.finish_domain_event($1::uuid, $2::text, $3::boolean, $4::text) AS updated",
    [eventId, worker, success, error ?? null]
  );
  if (!result.rows[0]?.updated) {
    console.warn("[cron/domain-events] lease lost before acknowledgement:", eventId);
  }
}
