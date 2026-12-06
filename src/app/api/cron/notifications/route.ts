/**
 * POST /api/cron/notifications
 * Delivers persisted notifications from the PostgreSQL queue with leased retries.
 */
import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getPool } from "@/lib/postgrest/pool";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { verifyCronSecret, cronUnauthorized } from "@/lib/cron-auth";
import { deliverNotification, type Channel } from "@/lib/notifications";

export const runtime = "nodejs";
export const maxDuration = 60;

type QueueRow = { id: string; notification_id: string; attempts: number };

export async function POST(request: NextRequest): Promise<Response> {
  if (!verifyCronSecret(request)) return cronUnauthorized();

  const body = await request.json().catch(() => ({})) as { limit?: unknown };
  const limit = typeof body.limit === "number" && Number.isInteger(body.limit)
    ? Math.max(1, Math.min(50, body.limit))
    : 50;
  const worker = `notification-worker:${randomUUID()}`;
  const db = getPool();

  let jobs: QueueRow[];
  try {
    const claimed = await db.query(
      "SELECT * FROM private.claim_notification_deliveries($1, $2)",
      [worker, limit]
    );
    jobs = claimed.rows as QueueRow[];
  } catch (error) {
    console.error("[cron/notifications] claim failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Notification queue unavailable" }, { status: 503 });
  }

  let delivered = 0;
  let retried = 0;
  let dead = 0;
  for (const job of jobs) {
    try {
      const { data: notification, error: notificationError } = await (supabaseAdmin.from("notifications" as any) as any)
        .select("id,user_id,channel,status,metadata")
        .eq("id", job.notification_id)
        .maybeSingle();
      if (notificationError || !notification) throw new Error(notificationError?.message || "Notification not found");

      // A worker may have sent the provider message and crashed before queue ack.
      // The persisted sent state prevents a second send on the next lease.
      if (notification.status === "sent") {
        await finish(db, job.id, worker, true);
        delivered++;
        continue;
      }

      const { data: profile, error: profileError } = await supabaseAdmin
        .from("profiles")
        .select("email,phone,name")
        .eq("id", notification.user_id)
        .maybeSingle();
      if (profileError || !profile) throw new Error(profileError?.message || "Notification recipient not found");

      await deliverNotification(job.notification_id, notification.channel as Channel, {
        email: profile.email || "",
        phone: profile.phone || null,
        name: profile.name || "",
      });

      const { data: after, error: afterError } = await (supabaseAdmin.from("notifications" as any) as any)
        .select("status,metadata")
        .eq("id", job.notification_id)
        .maybeSingle();
      if (afterError || !after) throw new Error(afterError?.message || "Notification status unavailable");

      if (after.status === "sent") {
        await finish(db, job.id, worker, true);
        delivered++;
      } else {
        const metadata = after.metadata && typeof after.metadata === "object"
          ? after.metadata as Record<string, unknown>
          : {};
        const reason = typeof metadata.error === "string" ? metadata.error : "Provider did not confirm delivery";
        await finish(db, job.id, worker, false, reason);
        if (Number(job.attempts) >= 8) dead++; else retried++;
      }
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 1800);
      await finish(db, job.id, worker, false, reason);
      if (Number(job.attempts) >= 8) dead++; else retried++;
    }
  }

  return NextResponse.json({
    success: true,
    claimed: jobs.length,
    delivered,
    retryScheduled: retried,
    deadLettered: dead,
  }, { headers: { "Cache-Control": "no-store" } });
}

async function finish(
  db: ReturnType<typeof getPool>,
  queueId: string,
  worker: string,
  success: boolean,
  error?: string
): Promise<void> {
  const result = await db.query(
    "SELECT private.finish_notification_delivery($1::uuid, $2::text, $3::boolean, $4::text) AS updated",
    [queueId, worker, success, error ?? null]
  );
  if (!result.rows[0]?.updated) {
    console.warn("[cron/notifications] lease lost before acknowledgement:", queueId);
  }
}
