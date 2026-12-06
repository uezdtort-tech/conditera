/**
 * POST /api/cron/automation-events
 * Optional integration delivery worker. Its outages never block app business events.
 */
import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getPool } from "@/lib/postgrest/pool";
import { verifyCronSecret, cronUnauthorized } from "@/lib/cron-auth";

export const runtime = "nodejs";
export const maxDuration = 60;

type AutomationDelivery = {
  id: string;
  event_id: string;
  event_type: string;
  idempotency_key: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
  attempts: number;
};

const EVENT_NAME = /^[a-z][a-z0-9_.-]{1,119}$/;

export async function POST(request: NextRequest): Promise<Response> {
  if (!verifyCronSecret(request)) return cronUnauthorized();

  const base = (process.env.N8N_WEBHOOK_BASE_URL || "").trim().replace(/\/+$/, "");
  const secret = (process.env.N8N_WEBHOOK_SECRET || "").trim();
  if (!base || !secret) {
    return NextResponse.json(
      { error: "Optional automation delivery is not configured; no deliveries were claimed", code: "N8N_NOT_CONFIGURED" },
      { status: 503 }
    );
  }

  const body = await request.json().catch(() => ({})) as { limit?: unknown };
  const limit = typeof body.limit === "number" && Number.isInteger(body.limit)
    ? Math.max(1, Math.min(50, body.limit))
    : 50;
  const worker = `conditera-n8n:${randomUUID()}`;
  const db = getPool();

  let deliveries: AutomationDelivery[];
  try {
    const claimed = await db.query(
      "SELECT * FROM private.claim_automation_deliveries($1, $2)",
      [worker, limit]
    );
    deliveries = claimed.rows as AutomationDelivery[];
  } catch (error) {
    console.error("[cron/automation-events] claim failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Automation delivery queue unavailable" }, { status: 503 });
  }

  let delivered = 0;
  let retried = 0;
  let dead = 0;
  for (const delivery of deliveries) {
    try {
      if (!EVENT_NAME.test(delivery.event_type)) throw new Error("Invalid event type");
      const response = await fetch(`${base}/conditera-${delivery.event_type}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-N8N-Secret": secret,
          "Idempotency-Key": delivery.idempotency_key,
          "X-Conditera-Event-Id": delivery.event_id,
        },
        body: JSON.stringify({
          id: delivery.event_id,
          type: delivery.event_type,
          aggregate: { type: delivery.aggregate_type, id: delivery.aggregate_id },
          payload: delivery.payload,
          occurredAt: new Date().toISOString(),
          source: "conditera",
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`n8n webhook returned HTTP ${response.status}`);
      await finish(db, delivery.id, worker, true);
      delivered++;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1800);
      await finish(db, delivery.id, worker, false, message);
      if (Number(delivery.attempts) >= 12) dead++; else retried++;
    }
  }

  return NextResponse.json({
    success: true,
    claimed: deliveries.length,
    delivered,
    retryScheduled: retried,
    deadLettered: dead,
  }, { headers: { "Cache-Control": "no-store" } });
}

async function finish(
  db: ReturnType<typeof getPool>,
  deliveryId: string,
  worker: string,
  success: boolean,
  error?: string
): Promise<void> {
  const result = await db.query(
    "SELECT private.finish_automation_delivery($1::uuid, $2::text, $3::boolean, $4::text) AS updated",
    [deliveryId, worker, success, error ?? null]
  );
  if (!result.rows[0]?.updated) {
    console.warn("[cron/automation-events] lease lost before acknowledgement:", deliveryId);
  }
}
