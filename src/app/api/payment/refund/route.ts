/**
 * GET /api/payment/refund — только чтение исторических записей возвратов.
 * POST отключён: прямые расчёты сторон не проходят через финансовый контур
 * Conditera, поэтому платформа не принимает и не исполняет возвраты.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
// Единый auth-контракт (Bearer + cookie cd_session) вместо getCurrentUser
// (GoTrue-зависимый, в локальном runtime всегда 401).
import { getUserFromRequest } from "@/lib/auth";
import { forbiddenResponse, unauthorizedResponse } from "@/lib/supabase/auth";
import { handleRouteError } from "@/lib/http-helpers";

export const runtime = "nodejs";

const REFUND_EXECUTOR_ROLES = ["ADMIN", "SUPER_ADMIN"];
// Возврат возможен только по захваченному платежу (YooKassa: refund только для succeeded)

/**
 * GET /api/payment/refund — возвраты текущего пользователя.
 *   ?order_id=X → возвраты заказа X (+ платёж заказа для формы возврата)
 *   без параметра → все возвраты по заказам пользователя.
 * Возвращает: { refunds: [...], payment?: {...} }
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = await getUserFromRequest(request);
    if (!user) return unauthorizedResponse();

    const isAdmin = (user.roles as string[]).some((r) => REFUND_EXECUTOR_ROLES.includes(r));
    const orderId = new URL(request.url).searchParams.get("order_id");

    if (orderId) {
      const { data: order, error: orderErr } = await supabaseAdmin
        .from("orders")
        .select("id, user_id, metadata")
        .eq("id", orderId)
        .maybeSingle();
      if (orderErr || !order) {
        return NextResponse.json({ error: "Заказ не найден" }, { status: 404 });
      }
      if (order.user_id !== user.id && !isAdmin) {
        return forbiddenResponse("Нет доступа к возвратам этого заказа");
      }
      const orderMetadata = (order.metadata ?? {}) as Record<string, unknown>;
      if (orderMetadata.payment_method === "sbp") {
        return NextResponse.json({ refunds: [], payment: null, directSettlement: true });
      }

      const { data: refunds } = await supabaseAdmin
        .from("refunds")
        .select(
          "id, payment_id, order_id, amount, reason, status, initiated_by, rejection_reason, created_at, updated_at"
        )
        .eq("order_id", orderId)
        .order("created_at", { ascending: false });

      // Платёж заказа — для формы возврата (paymentId, доступная сумма)
      const { data: payment } = await supabaseAdmin
        .from("payments")
        .select("id, amount, status, refund_amount, currency")
        .eq("order_id", orderId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      return NextResponse.json({ refunds: refunds || [], payment: payment || null });
    }

    // Без order_id: все заказы пользователя → их возвраты
    const { data: myOrders } = await supabaseAdmin
      .from("orders")
      .select("id")
      .eq("user_id", user.id)
      .limit(500);
    const orderIds = (myOrders || []).map((o: { id: string }) => o.id);
    if (orderIds.length === 0) {
      return NextResponse.json({ refunds: [] });
    }

    const { data: refunds } = await supabaseAdmin
      .from("refunds")
      .select(
        "id, payment_id, order_id, amount, reason, status, initiated_by, rejection_reason, created_at, updated_at"
      )
      .in("order_id", orderIds)
      .order("created_at", { ascending: false });

    return NextResponse.json({ refunds: refunds || [] });
  } catch (error) {
    // DEPLOY-01 §3: неожиданные ошибки — в единый журнал (captureServerError)
    return handleRouteError(error, {
      route: "/api/payment/refund",
      component: "payments",
      requestId: request.headers.get("x-request-id") ?? undefined,
    });
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return unauthorizedResponse();

  return NextResponse.json(
    {
      error: "Conditera не принимает и не исполняет возвраты. По прямому расчёту стороны урегулируют возврат самостоятельно.",
      code: "DIRECT_SETTLEMENT_NO_PLATFORM_REFUNDS",
    },
    { status: 409 }
  );
}
