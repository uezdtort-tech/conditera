/**
 * GET /api/cron/status — последние запуски cron/n8n из отдельного журнала.
 * POST /api/cron/status — append-only запись одного запуска.
 *
 * Machine-to-machine access uses X-Cron-Secret; interactive access requires
 * a valid application session and an active ADMIN/SUPER_ADMIN role from DB.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getUserFromRequest } from "@/lib/auth";
import { verifyCronSecret, cronUnauthorized } from "@/lib/cron-auth";

export const runtime = "nodejs";

const MAX_LOGS = 50;
const ALLOWED_STATUSES = new Set(["success", "failed", "running"]);

interface CronRun {
  id: string;
  workflow: string;
  status: "success" | "failed" | "running";
  timestamp: string;
  duration?: number;
  sent?: number;
  notified?: number;
  totalPoints?: number;
  errorMessage?: string;
}

type CronRunRow = {
  id: string;
  workflow: string;
  status: CronRun["status"];
  created_at: string;
  duration: number | null;
  sent: number | null;
  notified: number | null;
  total_points: number | null;
  error_message: string | null;
};

function toCronRun(row: CronRunRow): CronRun {
  return {
    id: row.id,
    workflow: row.workflow,
    status: row.status,
    timestamp: row.created_at,
    ...(row.duration !== null ? { duration: row.duration } : {}),
    ...(row.sent !== null ? { sent: row.sent } : {}),
    ...(row.notified !== null ? { notified: row.notified } : {}),
    ...(row.total_points !== null ? { totalPoints: row.total_points } : {}),
    ...(row.error_message !== null ? { errorMessage: row.error_message } : {}),
  };
}

async function authorizeRead(req: NextRequest): Promise<Response | null> {
  if (verifyCronSecret(req)) return null;
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: "Не авторизован" }, { status: 401 });
  if (!user.roles.some((role) => role === "ADMIN" || role === "SUPER_ADMIN")) {
    return NextResponse.json({ error: "Недостаточно прав" }, { status: 403 });
  }
  return null;
}

export async function GET(req: NextRequest): Promise<Response> {
  const denied = await authorizeRead(req);
  if (denied) return denied;

  try {
    // The table is intentionally server-only; keep the generated client schema
    // decoupled until the next Supabase type-generation pass.
    const { data, error } = await (supabaseAdmin.from("cron_run_logs" as any) as any)
      .select("id,workflow,status,created_at,duration,sent,notified,total_points,error_message")
      .order("created_at", { ascending: false })
      .limit(MAX_LOGS);

    if (error) {
      console.error("[cron/status] load error:", error.message);
      throw new Error("Cron history is unavailable");
    }

    const runs = ((data ?? []) as CronRunRow[]).map(toCronRun);
    return NextResponse.json(
      { runs, total: runs.length },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[cron/status] GET failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  if (!verifyCronSecret(req)) return cronUnauthorized();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Некорректный JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 });
  }

  const input = body as Record<string, unknown>;
  const workflow = typeof input.workflow === "string" ? input.workflow.trim() : "";
  if (!workflow || workflow.length > 100) {
    return NextResponse.json({ error: "workflow обязателен и должен быть короче 100 символов" }, { status: 400 });
  }
  if (typeof input.status !== "string" || !ALLOWED_STATUSES.has(input.status)) {
    return NextResponse.json({ error: "status должен быть success, failed или running" }, { status: 400 });
  }

  const numericFields = ["duration", "sent", "notified", "totalPoints"] as const;
  for (const field of numericFields) {
    const value = input[field];
    const mustBeInteger = field !== "duration";
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (mustBeInteger && !Number.isInteger(value)))
    ) {
      return NextResponse.json({
        error: field + (mustBeInteger ? " должен быть неотрицательным целым числом" : " должен быть неотрицательным числом"),
      }, { status: 400 });
    }
  }
  if (input.errorMessage !== undefined && (
    typeof input.errorMessage !== "string" || input.errorMessage.length > 1000
  )) {
    return NextResponse.json({ error: "errorMessage должен быть строкой до 1000 символов" }, { status: 400 });
  }

  const insertRow = {
    workflow,
    status: input.status,
    ...(typeof input.duration === "number" ? { duration: input.duration } : {}),
    ...(typeof input.sent === "number" ? { sent: Math.trunc(input.sent) } : {}),
    ...(typeof input.notified === "number" ? { notified: Math.trunc(input.notified) } : {}),
    ...(typeof input.totalPoints === "number" ? { total_points: Math.trunc(input.totalPoints) } : {}),
    ...(typeof input.errorMessage === "string" ? { error_message: input.errorMessage } : {}),
  };

  try {
    const { data, error } = await (supabaseAdmin.from("cron_run_logs" as any) as any)
      .insert(insertRow)
      .select("id,workflow,status,created_at,duration,sent,notified,total_points,error_message")
      .single();

    if (error || !data) {
      console.error("[cron/status] insert error:", error?.message ?? "No row returned");
      throw new Error("Cron run could not be recorded");
    }

    const run = toCronRun(data as CronRunRow);
    return NextResponse.json({ success: true, run }, { status: 201 });
  } catch (error) {
    console.error("[cron/status] POST failed:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
