/**
 * POST /api/payment/create — создание платежа через YooKassa.
 *
 * Тело: { orderId, installmentPlanId? }
 * Возвращает: { paymentUrl, paymentId }
 *
 * Auth: AUTHENTICATED
 * Rate limit: 5 запросов/мин с IP
 *
 * P0 (pay0-2):
 *  - запись в payments только в СУЩЕСТВУЮЩИЕ колонки (миграция 0002:
 *    order_id, yookassa_payment_id, amount, currency, status, method,
 *    metadata) — раньше писались несуществующие user_id/gateway_txn_id/
 *    gateway_response, а ошибка insert не проверялась → платежи молча
 *    не сохранялись и webhook не мог их найти;
 *  - дедупликация по yookassa_payment_id (детерминированный
 *    Idempotence-Key в lib возвращает тот же платёж при ретрае);
 *  - блокировка повторной оплаты по валидным статусам (статуса "paid"
 *    не существует в enum payment_status);
 *  - суммы в рублях (orders.total — рубли).
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getUserFromRequest } from "@/lib/auth";
import { createPayment, isYookassaConfigured, isPaymentStubModeEnabled } from "@/lib/yookassa";
import { enforceRateLimit, getClientIP, RATE_LIMITS } from "@/lib/rate-limit";
import { handleRouteError } from "@/lib/http-helpers";

export const runtime = "nodejs";

// Статусы, означающие «деньги уже получены» (enum payment_status:
// pending | waiting_for_capture | succeeded | escrow | released | cancelled | refunded)
const PAID_ORDER_STATUSES = new Set(["escrow", "succeeded", "released"]);

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const ip = getClientIP(request);
    const blocked = await enforceRateLimit(
      request,
      `payment-create:${ip}`,
      RATE_LIMITS.payment.limit,
      RATE_LIMITS.payment.windowMs
    );
    if (blocked) return blocked as unknown as NextResponse;

    const user = await getUserFromRequest(request);
    if (!user) return NextResponse.json({ error: "Не авторизован" }, { status: 401 });

    if (process.env.ENABLE_LEGACY_YOOKASSA_CHECKOUT !== "true") {
      return NextResponse.json(
        {
          error: "В первом этапе Conditera не принимает и не переводит деньги. Расчёт выполняется напрямую между покупателем и кондитером.",
          code: "PLATFORM_PAYMENTS_DISABLED",
        },
        { status: 409 }
      );
    }

    const body = (await request.json().catch(() => null)) as {
      orderId?: unknown;
      installmentPlanId?: unknown;
    } | null;

    const orderId = typeof body?.orderId === "string" ? body.orderId : "";
    const installmentPlanId =
      typeof body?.installmentPlanId === "string" ? body.installmentPlanId : undefined;

    if (!orderId) {
      return NextResponse.json({ error: "orderId обязателен" }, { status: 400 });
    }

    const { data: order, error } = await supabaseAdmin
      .from("orders")
      .select("id, number, total, user_id, payment_status, status, metadata")
      .eq("id", orderId)
      .maybeSingle();

    if (error || !order) return NextResponse.json({ error: "Заказ не найден" }, { status: 404 });
    if (order.user_id !== user.id) return NextResponse.json({ error: "Нет доступа" }, { status: 403 });
    const orderMetadata = (order.metadata ?? {}) as Record<string, unknown>;
    const paymentMethod = typeof orderMetadata.payment_method === "string" ? orderMetadata.payment_method : null;
    // Заказы первого этапа рассчитываются сторонами напрямую. Нельзя создать
    // для них платёж через старый YooKassa endpoint даже прямым HTTP-вызовом.
    if (paymentMethod === "sbp") {
      return NextResponse.json(
        { error: "Для этого заказа расчёт выполняется покупателем и кондитером напрямую. Conditera не создаёт платёж.", code: "DIRECT_SETTLEMENT_ONLY" },
        { status: 409 }
      );
    }
    if (PAID_ORDER_STATUSES.has(order.payment_status)) {
      return NextResponse.json({ error: "Заказ уже оплачен" }, { status: 400 });
    }
    // P1.1 §2: отменённый/возвращённый заказ не оплачивается повторно —
    // webhook перевёл бы его в escrow при статусе CANCELLED и деньги «зависли» бы
    // вне выплаты (escrow-release пропускает CANCELLED).
    if (
      ["CANCELLED", "REFUNDED", "COMPLETED"].includes(order.status) ||
      order.payment_status === "refunded"
    ) {
      return NextResponse.json(
        { error: "Заказ отменён или завершён — оплата невозможна" },
        { status: 409 }
      );
    }

    // P1.1: новое поколение попытки оплаты после отмены. Отменённый платёж
    // в течение 24 ч YooKassa вернёт по старому Idempotence-Key как есть
    // (мёртвый confirmation_url) — суффикс «:N» открывает новую попытку,
    // сохраняя идемпотентность ретраев внутри поколения.
    const { data: priorPayments } = await supabaseAdmin
      .from("payments")
      .select("status")
      .eq("order_id", orderId);
    const priorRows = (priorPayments as { status: string }[] | null) ?? [];
    const hasCancelledAttempt = priorRows.some((p) => p.status === "cancelled");
    const idempotenceKeySuffix = hasCancelledAttempt ? `:${priorRows.length}` : undefined;

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

    if (!isYookassaConfigured()) {
      // Legacy provider flow for non-direct orders only. New marketplace
      // orders use direct settlement and are rejected by the guard above.
      // В production жёсткий 503: без шлюза деньги не имитируем.
      if (process.env.NODE_ENV !== "production" || isPaymentStubModeEnabled()) {
        return NextResponse.json({
          paymentUrl: `/checkout/success?orderId=${orderId}&demo=true&paymentMode=stub`,
          paymentId: null,
          isStub: true,
          paymentStatus: "pending",
        });
      }
      return NextResponse.json({ error: "Платёжный шлюз не настроен" }, { status: 503 });
    }

    const paymentResult = await createPayment({
      amount: Number(order.total), // рубли
      description: `Заказ ${order.number || orderId}`,
      // P1.1: возврат после оплаты — на страницу success (параметр order=
      // страницы чекаута раньше нигде не читался).
      returnUrl: `${appUrl}/checkout/success?orderId=${orderId}`,
      orderId,
      metadata: installmentPlanId ? { installmentPlanId } : undefined,
      idempotenceKeySuffix,
    });

    if (!paymentResult?.success || !paymentResult.payment?.confirmation?.confirmation_url) {
      return NextResponse.json({ error: "Не удалось создать платёж" }, { status: 502 });
    }

    const yookassaPaymentId = paymentResult.payment.id;

    // Идемпотентная запись в БД: ретрай с тем же Idempotence-Key вернёт
    // тот же платёж провайдера — не создаём дубликат строки.
    const { data: existingPayment } = await supabaseAdmin
      .from("payments")
      .select("id")
      .eq("yookassa_payment_id", yookassaPaymentId)
      .maybeSingle();

    if (!existingPayment) {
      // Только колонки, существующие в миграции 0002; ошибка ОБЯЗАТЕЛЬНО
      // проверяется (раньше insert падал молча).
      // PAY-1: upsert по yookassa_payment_id (UNIQUE, 0002) — гонка двух
      // параллельных запросов даёт одну строку без unique-violation шума.
      const { error: insertErr } = await supabaseAdmin
        .from("payments")
        .upsert(
          {
            order_id: orderId,
            yookassa_payment_id: yookassaPaymentId,
            amount: Number(order.total), // рубли
            currency: "RUB",
            status: "pending",
            method: "yookassa",
            metadata: {
              confirmation_url: paymentResult.payment.confirmation.confirmation_url,
              installment_plan_id: installmentPlanId ?? null,
            },
          },
          { onConflict: "yookassa_payment_id", ignoreDuplicates: true }
        );

      if (insertErr) {
        // Не отдаём confirmation_url, пока локальный финансовый ledger
        // не подтверждён. Иначе webhook сможет перевести заказ в escrow,
        // не имея локальной payment-записи для возврата/сверки.
        console.error("[payment/create] payments insert failed:", insertErr.message);
        return NextResponse.json(
          { error: "Не удалось зафиксировать платёж. Повторите попытку." },
          { status: 503 }
        );
      }
    }

    // Update order payment status
    const { data: orderUpdated, error: orderUpdErr } = await supabaseAdmin
      .from("orders")
      .update({ payment_status: "pending" })
      .eq("id", orderId)
      .eq("status", order.status)
      .eq("payment_status", order.payment_status)
      .select("id");
    if (orderUpdErr) {
      console.error("[payment/create] orders payment_status update failed:", orderUpdErr.message);
      return NextResponse.json(
        { error: "Не удалось зафиксировать состояние заказа перед оплатой" },
        { status: 503 }
      );
    }
    if (!orderUpdated || orderUpdated.length === 0) {
      // Заказ был отменён/изменён параллельно созданию платежа. Не выдаём
      // confirmation_url для устаревшего состояния.
      return NextResponse.json(
        { error: "Заказ изменился во время создания платежа. Обновите страницу." },
        { status: 409 }
      );
    }

    return NextResponse.json({
      paymentUrl: paymentResult.payment.confirmation.confirmation_url,
      paymentId: yookassaPaymentId,
    });
  } catch (error: unknown) {
    return handleRouteError(error, {
      route: "/api/payment/create",
      component: "payments",
      requestId: request.headers.get("x-request-id") ?? undefined,
    });
  }
}
