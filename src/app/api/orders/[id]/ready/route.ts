/**
 * POST /api/orders/[id]/ready — отметка готовности (ТЗ §7, §35).
 *
 * Расширяет существующий PATCH-переход PREPARING→READY гейтами:
 *   • чеклист производства завершён (все этапы, кроме handoff);
 *   • фото готовности приложено, если категория его требует (§35).
 *
 * После READY: резерв производства освобождается (side effect движка),
 * авто-resolve задач риска.
 */

import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { loadOrderLite, canOperateOrder } from "@/lib/ops/order-access";
import { applyOrderTransition, LifecycleError } from "@/lib/ops/lifecycle";
import { materializeOpsTasks } from "@/lib/ops/rules";
import { recalculateOrderRisk } from "@/lib/ops/risk-engine";
import { handleRouteError } from "@/lib/http-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    const { id } = await params;
    const user = await getUserFromRequest(request);
    if (!user) {
      return NextResponse.json(
        { error: "UNAUTHORIZED", message: "Требуется аутентификация" },
        { status: 401 }
      );
    }

    const order = await loadOrderLite(id);
    if (!order) {
      return NextResponse.json(
        { error: "NOT_FOUND", message: "Заказ не найден" },
        { status: 404 }
      );
    }
    if (!(await canOperateOrder(order, user.id))) {
      return NextResponse.json(
        { error: "FORBIDDEN", message: "Нет доступа к производственному контуру заказа" },
        { status: 403 }
      );
    }

    // Если заказ ведётся через производственные партии, READY разрешён
    // только после завершения каждой партии с зафиксированным фактическим выходом.
    // Заказы без партий сохраняют существующий checklist/photo workflow.
    const { data: productionBatches, error: batchesError } = await supabaseAdmin
      .from("recipe_production_batches")
      .select("id, status, actual_qty, actual_unit")
      .eq("order_id", id);
    if (batchesError) {
      console.error("[orders/[id]/ready] production batch check failed:", batchesError.message);
      return NextResponse.json(
        { error: "PRODUCTION_BATCH_CHECK_FAILED", message: "Не удалось проверить производственные партии" },
        { status: 503 }
      );
    }
    const incompleteBatches = (productionBatches ?? []).filter((batch) =>
      batch.status !== "completed" ||
      batch.actual_qty == null ||
      !String(batch.actual_unit ?? "").trim()
    );
    if (incompleteBatches.length > 0) {
      return NextResponse.json(
        {
          error: "PRODUCTION_BATCHES_INCOMPLETE",
          message: "Нельзя отметить заказ готовым: завершите все производственные партии и внесите фактический выход",
          detail: { incomplete_batch_ids: incompleteBatches.map((batch) => batch.id) },
        },
        { status: 409 }
      );
    }

    try {
      await applyOrderTransition({
        orderId: id,
        to: "READY",
        actorId: user.id,
        actorRoles: user.roles,
        skipRoleCheck: true,
      });
    } catch (err) {
      if (err instanceof LifecycleError) {
        const status =
          err.code === "ORDER_NOT_FOUND"
            ? 404
            : err.code === "QC_GATE_FAILED" || err.code === "READY_PHOTO_REQUIRED"
              ? 422
              : 409;
        return NextResponse.json(
          { error: err.code, message: err.message, detail: err.detail },
          { status }
        );
      }
      throw err;
    }

    void materializeOpsTasks(true).catch(() => {});
    void recalculateOrderRisk(id).catch(() => {});

    return NextResponse.json({ ok: true, status: "READY" });
  } catch (err) {
    return handleRouteError(err, {
      route: "/api/orders/[id]/ready",
      component: "orders",
      requestId: request.headers.get("x-request-id") ?? undefined,
    });
  }
}
