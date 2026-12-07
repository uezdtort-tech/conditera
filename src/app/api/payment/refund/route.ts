/**
 * POST /api/payment/refund — возврат (Модуль 10).
 *
 * Тело: { paymentId, amount (рубли), reason }
 * Возвращает: { refund }
 *
 * P0 (pay0-5→6):
 *  - ПОКУПАТЕЛЬ (owner заказа) создаёт ТОЛЬКО заявку:
 *    refunds.status='requested', деньги не двигаются, провайдер не
 *    вызывается. Раньше владелец заказа мог сам себе вернуть деньги
 *    сразу после получения торта.
 *  - Исполнение возврата — только ADMIN/SUPER_ADMIN (INSPECTOR — нет).
 *  - Лимит суммы: amount ≤ payments.amount − подтверждённое и зарезервированное;
 *    refund_amount хранит только подтверждённые провайдером возвраты.
 *  - Суммы в РУБЛЯХ (как payments.amount): убран ошибочный amount/100,
 *    который для рублёвых платежей возвращал 1/100 суммы.
 *  - Провайдер вызывается через lib с детерминированным ключом от
 *    refund-записи (`uezd_konditer:refund:{refundId}`) — повторный
 *    вызов не задвоит деньги, частичные возвраты не конфликтуют.
 *
 * PAY-1 (аудит платёжного контура @ 688afc9):
 *  - атомарное резервирование по reservation_id через RPC reserve_refund (0140) —
 *    параллельные возвраты не превышают сумму платежа; при отсутствии RPC — fail-closed;
 *  - двухступенчатость: после 2xx провайдера refunds.status='processing',
 *    финальный 'processed' и payments/orders 'refunded' выставляет только
 *    подтверждённый webhook refund.succeeded.
 */
import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase/admin";
// Единый auth-контракт (Bearer + cookie cd_session) вместо getCurrentUser
// (GoTrue-зависимый, в локальном runtime всегда 401).
import { getUserFromRequest } from "@/lib/auth";
import { forbiddenResponse, unauthorizedResponse } from "@/lib/supabase/auth";
import { refundPayment } from "@/lib/yookassa";
import { emitEvent } from "@/lib/n8n";
import { recordFinancialEntrySafe } from "@/lib/financial-ledger";
import { handleRouteError } from "@/lib/http-helpers";

export const runtime = "nodejs";

const REFUND_EXECUTOR_ROLES = ["ADMIN", "SUPER_ADMIN"];
// Возврат возможен только по захваченному платежу (YooKassa: refund только для succeeded)
const REFUNDABLE_PAYMENT_STATUSES = ["succeeded"];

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
  try {
    const user = await getUserFromRequest(request);
    if (!user) return unauthorizedResponse();

    const body = (await request.json().catch(() => null)) as {
      paymentId?: unknown;
      amount?: unknown;
      reason?: unknown;
      idempotencyKey?: unknown;
    } | null;

    // Идемпотентность (миграция 0041): клиент шлёт Idempotency-Key —
    // повторный запрос возвращает ТУ ЖЕ заявку, а не новую.
    const idempotencyKey =
      request.headers.get("idempotency-key")?.trim() ||
      (typeof body?.idempotencyKey === "string" ? body.idempotencyKey.trim() : "") ||
      "";
    if (idempotencyKey.length > 200) {
      return NextResponse.json({ error: "Idempotency-Key слишком длинный" }, { status: 422 });
    }

    const paymentId = typeof body?.paymentId === "string" ? body.paymentId : "";
    const amount = typeof body?.amount === "number" && Number.isFinite(body.amount) ? body.amount : 0;
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";

    if (!paymentId || amount <= 0 || !reason) {
      return NextResponse.json(
        { error: "paymentId, amount (рубли) и reason обязательны" },
        { status: 400 }
      );
    }
    if (reason.length > 1000) {
      return NextResponse.json({ error: "reason слишком длинный (макс 1000)" }, { status: 422 });
    }

    // Идемпотентный повтор: та же заявка от этого пользователя — вернуть её (200)
    if (idempotencyKey) {
      const { data: existing } = await supabaseAdmin
        .from("refunds")
        .select(
          "id, payment_id, order_id, amount, reason, status, initiated_by, rejection_reason, created_at, updated_at"
        )
        .eq("initiated_by", user.id)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (existing) {
        return NextResponse.json(
          { refund: existing, duplicate: true, message: "Заявка уже была принята ранее" },
          { status: 200 }
        );
      }
    }

    // Загрузить платёж
    const { data: payment, error: payErr } = await supabaseAdmin
      .from("payments")
      .select("id, order_id, amount, status, yookassa_payment_id, refund_amount, refund_reserved_amount")
      .eq("id", paymentId)
      .single();
    if (payErr || !payment) {
      return NextResponse.json({ error: "Платёж не найден" }, { status: 404 });
    }

    const { data: order, error: orderErr } = await supabaseAdmin
      .from("orders")
      .select("id, user_id, number, metadata")
      .eq("id", payment.order_id)
      .single();
    if (orderErr || !order) {
      return NextResponse.json({ error: "Заказ не найден" }, { status: 404 });
    }
    const orderMetadata = (order.metadata ?? {}) as Record<string, unknown>;
    if (orderMetadata.payment_method === "sbp") {
      return NextResponse.json(
        {
          error: "Этот заказ рассчитан напрямую между покупателем и кондитером. Conditera не принимает и не исполняет возвраты по таким расчётам.",
          code: "DIRECT_SETTLEMENT_NO_PLATFORM_REFUND",
        },
        { status: 409 }
      );
    }

    const isAdmin = user.roles.some((r: string) => REFUND_EXECUTOR_ROLES.includes(r));
    const isOwner = order.user_id === user.id;
    if (!isAdmin && !isOwner) {
      return forbiddenResponse("Только владелец или админ");
    }

    // Статус платежа должен позволять возврат
    if (!REFUNDABLE_PAYMENT_STATUSES.includes(payment.status)) {
      return NextResponse.json(
        { error: `Возврат невозможен: платёж в статусе ${payment.status}` },
        { status: 400 }
      );
    }

    // Лимит: не больше остатка к возврату
    const alreadyRefunded = Number(payment.refund_amount) || 0;
    const alreadyReserved = Number(payment.refund_reserved_amount) || 0;
    const remaining = Number(payment.amount) - alreadyRefunded - alreadyReserved;
    if (amount > remaining) {
      return NextResponse.json(
        { error: `Сумма возврата превышает доступную (макс ${remaining} ₽)` },
        { status: 400 }
      );
    }

    // === Покупатель: только заявка, деньги не двигаются ===
    if (!isAdmin) {
      // Защита от двойного клика (uq_refunds_one_requested_per_payment, 0041):
      // если открытая заявка уже есть — возвращаем её вместо ошибки/дубликата.
      const { data: openRequest } = await supabaseAdmin
        .from("refunds")
        .select(
          "id, payment_id, order_id, amount, reason, status, initiated_by, rejection_reason, created_at, updated_at"
        )
        .eq("payment_id", paymentId)
        .eq("status", "requested")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (openRequest) {
        return NextResponse.json(
          {
            refund: openRequest,
            duplicate: true,
            message: "Заявка на возврат по этому платежу уже открыта",
          },
          { status: 200 }
        );
      }

      const { data: refund, error: refundErr } = await supabaseAdmin
        .from("refunds")
        .insert({
          payment_id: paymentId,
          order_id: payment.order_id,
          amount,
          reason,
          initiated_by: user.id,
          status: "requested",
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        })
        .select()
        .single();

      // 23505: гонка двух параллельных POST с одним ключом/платежом —
      // вернуть уже созданную заявку вместо 500.
      if (refundErr && (refundErr as { code?: string }).code === "23505") {
        const { data: raced } = idempotencyKey
          ? await supabaseAdmin
              .from("refunds")
              .select(
                "id, payment_id, order_id, amount, reason, status, initiated_by, rejection_reason, created_at, updated_at"
              )
              .eq("initiated_by", user.id)
              .eq("idempotency_key", idempotencyKey)
              .maybeSingle()
          : await supabaseAdmin
              .from("refunds")
              .select(
                "id, payment_id, order_id, amount, reason, status, initiated_by, rejection_reason, created_at, updated_at"
              )
              .eq("payment_id", paymentId)
              .eq("status", "requested")
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();
        if (raced) {
          return NextResponse.json(
            { refund: raced, duplicate: true, message: "Заявка уже была принята ранее" },
            { status: 200 }
          );
        }
      }

      if (refundErr) {
        console.error("[payment/refund] insert failed:", refundErr.message);
        return NextResponse.json({ error: "Не удалось создать заявку на возврат" }, { status: 500 });
      }

      // n8n: refund.created (заявка покупателя, fail-safe)
      void emitEvent("refund.created", {
        refundId: refund.id,
        orderId: payment.order_id,
        amount,
      }).catch(() => {});

      // PAY-2: журнал — заявка создана (lifecycle, amount 0: деньги не двигались;
      // исполнение решит админ)
      void recordFinancialEntrySafe({
        entryType: "refund_requested",
        amount: 0,
        paymentId,
        orderId: payment.order_id,
        refundId: refund.id,
        actorId: user.id,
        idempotencyKey: `refund-requested:${refund.id}`,
        metadata: { reason, mode: process.env.NODE_ENV },
      });

      return NextResponse.json(
        {
          refund,
          message: "Заявка на возврат принята — решение примет администратор",
        },
        { status: 201 }
      );
    }

    // === Админ: исполняем возврат ===
    // PAY-1: атомарное резервирование остатка ДО обращения к провайдеру —
    // два параллельных возврата не могут совместно превысить сумму платежа.
    const reservationId = randomUUID();
    const { data: reserved, error: reserveErr } = await supabaseAdmin
      .rpc("reserve_refund", {
        p_payment_id: paymentId,
        p_amount: amount,
        p_reservation_id: reservationId,
      });

    if (reserveErr || typeof reserved !== "number") {
      const missingRpc = (reserveErr as { code?: string } | null)?.code === "PGRST202";
      console.error("[payment/refund] reserve_refund отказ:", reserveErr?.message);
      return NextResponse.json(
        { error: missingRpc ? "Возвраты временно недоступны: не применена миграция резервирования" : "Не удалось зарезервировать остаток возврата" },
        { status: missingRpc ? 503 : 409 }
      );
    }

    const { data: refund, error: refundErr } = await supabaseAdmin
      .from("refunds")
      .insert({
        payment_id: paymentId,
        order_id: payment.order_id,
        amount,
        reason,
        initiated_by: user.id,
        status: "approved",
        processed_by: user.id,
        // P1.1: ключ обязателен в записи — иначе ретрай с тем же
        // Idempotency-Key не найдётся в lookup выше и создаст ВТОРОЙ
        // возврат денег (уникальный индекс 0041: (initiated_by, key)).
        idempotency_key: idempotencyKey || null,
      })
      .select()
      .single();

    if (refundErr) {
      // P1.1: гонка двух одинаковых админских запросов — уникальный индекс
      // 0041 даёт 23505; возвращаем существующую заявку вместо ошибки.
      const pgCode = (refundErr as { code?: string }).code;
      if (pgCode === "23505" && idempotencyKey) {
        const { data: existing } = await supabaseAdmin
          .from("refunds")
          .select(
            "id, payment_id, order_id, amount, reason, status, initiated_by, rejection_reason, created_at, updated_at"
          )
          .eq("initiated_by", user.id)
          .eq("idempotency_key", idempotencyKey)
          .maybeSingle();
        if (existing) {
          const { error: duplicateReleaseErr } = await supabaseAdmin.rpc("release_refund_reservation", {
            p_reservation_id: reservationId,
          });
          if (duplicateReleaseErr) {
            console.error("[payment/refund] duplicate request reservation release failed:", duplicateReleaseErr.message);
          }
          return NextResponse.json(
            { refund: existing, duplicate: true, message: "Возврат уже был принят ранее" },
            { status: 200 }
          );
        }
      }
      console.error("[payment/refund] insert failed:", refundErr.message);
      // Компенсация: снимаем резерв при невозможности создать запись
      const { error: releaseErr } = await supabaseAdmin.rpc("release_refund_reservation", {
        p_reservation_id: reservationId,
      });
      if (releaseErr) {
        console.error("[payment/refund] failed to release reservation after insert failure:", releaseErr.message);
      }
      return NextResponse.json({ error: "Не удалось создать возврат" }, { status: 500 });
    }

    const { error: reservationLinkErr } = await supabaseAdmin
      .from("refund_reservations")
      .update({ refund_id: refund.id })
      .eq("reservation_id", reservationId);
    if (reservationLinkErr) {
      console.error("[payment/refund] failed to link reservation to refund row:", reservationLinkErr.message);
    }

    if (payment.yookassa_payment_id) {
      // Детерминированный ключ от refund-записи: ретрай безопасен,
      // частичные возвраты не конфликтуют между собой
      const result = await refundPayment(
        payment.yookassa_payment_id,
        amount,
        `Возврат по заказу ${payment.order_id}`,
        `uezd_konditer:refund:${refund.id}`
      );

      if (!result.success) {
        // refund остаётся 'approved', резерв снимаем — можно повторить
        console.error("[payment/refund] YooKassa refund failed:", result.error);
        const { error: releaseErr } = await supabaseAdmin.rpc("release_refund_reservation", {
          p_reservation_id: reservationId,
        });
        if (releaseErr) {
          console.error("[payment/refund] failed to release reservation after provider failure:", releaseErr.message);
        }
        // PAY-2: журнал — провайдер ОТКАЗАЛ (след компенсации резерва)
        void recordFinancialEntrySafe({
          entryType: "refund_send_failed",
          amount: 0,
          paymentId,
          orderId: payment.order_id,
          refundId: refund.id,
          actorId: user.id,
          idempotencyKey: `refund-send-failed:${refund.id}`,
          metadata: { provider: "yookassa", error: result.error ?? null },
        });
        return NextResponse.json(
          { error: result.error || "Ошибка возврата у провайдера", refundId: refund.id },
          { status: 502 }
        );
      }

      // Снимаем только этот reservation_id. Подтверждённый refund_amount
      // пишет исключительно webhook; если webhook уже пришёл, снятие резерва
      // не затронет подтверждённую сумму и не создаст двойной учёт.
      const { error: unreserveErr } = await supabaseAdmin.rpc("release_refund_reservation", {
        p_reservation_id: reservationId,
      });
      if (unreserveErr) {
        console.error("[payment/refund] failed to release temporary refund reservation:", unreserveErr.message, {
          paymentId,
          reservationId,
        });
      }

      // PAY-1: провайдер ПРИНЯЛ возврат (pending) — финальный 'processed'
      // выставит webhook refund.succeeded после подтверждения провайдером
      // (сверка getRefund в webhook).
      await supabaseAdmin
        .from("refunds")
        .update({
          yookassa_refund_id: result.refund?.id ?? null,
          status: "processing",
        })
        .eq("id", refund.id);

      // PAY-2: журнал — провайдер ПРИНЯЛ возврат (lifecycle, amount 0:
      // авторитетную −amount запишет webhook refund.succeeded дедупом по
      // provider refund id)
      void recordFinancialEntrySafe({
        entryType: "refund_sent",
        amount: 0,
        paymentId,
        orderId: payment.order_id,
        refundId: refund.id,
        actorId: user.id,
        idempotencyKey: `refund-sent:${refund.id}`,
        metadata: {
          provider: "yookassa",
          provider_refund_id: result.refund?.id ?? null,
        },
      });
    } else {
      // Mock/legacy платёж без provider id — фиксируем только в БД
      console.warn("[payment/refund] платёж без yookassa_payment_id — DB-only refund");
      const { data: rawDbOnlyResult, error: dbOnlyErr } = await supabaseAdmin
        .rpc("apply_db_only_refund", {
          p_payment_id: paymentId,
          p_refund_id: refund.id,
          p_reservation_id: reservationId,
        })
        .single();
      // The generated Supabase client has no typed signature for this local RPC.
      // Keep the database contract explicit instead of allowing an untyped {} result.
      const dbOnlyResult = rawDbOnlyResult as unknown as {
        total_refunded: number;
        fully_refunded: boolean;
        already_processed: boolean;
      } | null;
      if (dbOnlyErr || !dbOnlyResult) {
        console.error("[payment/refund] DB-only refund application failed:", dbOnlyErr?.message);
        return NextResponse.json({ error: "Не удалось завершить возврат в финансовом реестре" }, { status: 500 });
      }
      const { error: dbOnlyRefundStatusErr } = await supabaseAdmin
        .from("refunds")
        .update({ status: "processed", processed_at: new Date().toISOString() })
        .eq("id", refund.id);
      if (dbOnlyRefundStatusErr) {
        console.error("[payment/refund] DB-only refund status update failed:", dbOnlyRefundStatusErr.message);
        return NextResponse.json({ error: "Возврат проведён, но статус заявки требует сверки" }, { status: 500 });
      }
      if (dbOnlyResult.fully_refunded) {
        const { error: orderRefundErr } = await supabaseAdmin
          .from("orders")
          .update({ payment_status: "refunded" })
          .eq("id", payment.order_id);
        if (orderRefundErr) {
          console.error("[payment/refund] DB-only order status update failed:", orderRefundErr.message);
          return NextResponse.json({ error: "Возврат проведён, но статус заказа требует сверки" }, { status: 500 });
        }
      }

      // PAY-2: журнал — DB-only возврат ПОДТВЕРЖДЁН (−amount; provider db-only:
      // реального провайдера нет — это легаси/mock-dev платёж, production
      // новый платёж всегда имеет provider id)
      void recordFinancialEntrySafe({
        entryType: "refund_confirmed",
        amount: -amount,
        paymentId,
        orderId: payment.order_id,
        refundId: refund.id,
        actorId: user.id,
        idempotencyKey: `refund-confirmed:${refund.id}`,
        metadata: { provider: "db-only", mode: process.env.NODE_ENV },
      });

      // P1: webhook refund.succeeded не придёт (провайдера нет) — уведомляем
      // клиента отсюда (ТЗ §10; metadata.orderId, fail-safe)
      try {
        if (order.user_id) {
          const { sendNotification } = await import("@/lib/notifications");
          await sendNotification({
            userId: order.user_id,
            template: "REFUND_PROCESSED",
            vars: { amount, orderNumber: order.number || payment.order_id },
            metadata: { orderId: payment.order_id },
          });
        }
      } catch (e) {
        console.warn("[payment/refund] notification failed (non-blocking):", e);
      }
    }

    // n8n: refund.completed (исполнение админом — провайдер принял либо DB-only, fail-safe)
    void emitEvent("refund.completed", {
      refundId: refund.id,
      orderId: payment.order_id,
    }).catch(() => {});

    return NextResponse.json(
      {
        refund: {
          ...refund,
          status: payment.yookassa_payment_id ? "processing" : "processed",
        },
      },
      { status: 201 }
    );
  } catch (error) {
    // DEPLOY-01 §3: детали ошибки наружу не отдаём — в единый журнал
    return handleRouteError(error, {
      route: "/api/payment/refund",
      component: "payments",
      requestId: request.headers.get("x-request-id") ?? undefined,
    });
  }
}
