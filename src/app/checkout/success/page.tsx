"use client";

/**
 * /checkout/success — статус заказа и отметки сторон о прямом расчёте.
 *
 * Покупатель отмечает только факт отправки перевода. Получение подтверждает
 * кондитер вручную; страница никогда не считает это банковской проверкой.
 * Данные заказа и отметки загружаются с сервера.
 */

import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { CheckCircle2, Clock, CreditCard, Loader2, PackageCheck, XCircle } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { formatCurrency } from "@/lib/finance";
import { builderConfigParams, type CakeBuilderConfig } from "@/lib/cake-builder-pricing";
import { csrfFetch, getSessionAuthHeaders } from "@/lib/api-client";

interface SuccessOrderItem {
  product_title: string;
  quantity: number;
  unit_price: number;
  total: number;
  selected_attributes: Record<string, unknown> | null;
}

interface SuccessOrder {
  id: string;
  number: string;
  status: string;
  payment_status: string;
  subtotal: number | null;
  delivery_cost: number | null;
  discount: number | null;
  total: number;
  promo_code: string | null;
  delivery_date: string | null;
  delivery_type: string | null;
  delivery_address: string | null;
  delivery_city: string | null;
  notes: string | null;
  items?: SuccessOrderItem[];
  payment?: Array<{ status: string; amount: number }> | null;
}

const ORDER_STATUS_LABELS: Record<string, string> = {
  PENDING: "Заказ принят — ждём подтверждения кондитера",
  CONFIRMED: "Заказ подтверждён кондитером",
  PREPARING: "Готовится",
  READY: "Готов к выдаче",
  IN_DELIVERY: "В доставке",
  DELIVERED: "Доставлен",
  COMPLETED: "Выполнен",
  CANCELLED: "Отменён",
  REFUNDED: "Возврат оформлен",
};

interface SettlementState {
  status: "awaiting_transfer" | "buyer_marked_sent" | "seller_confirmed_received";
  bankVerified: false;
  events: Array<{ event_type: string; created_at: string }>;
}

/** custom-позиция: order_items.selected_attributes = снимок конфига конструктора. */
function isBuilderConfigSnapshot(attrs: Record<string, unknown>): boolean {
  return typeof attrs.productType === "string";
}

function itemParams(item: SuccessOrderItem): Array<{ label: string; value: string }> {
  const attrs = item.selected_attributes;
  if (!attrs || typeof attrs !== "object") return [];
  if (isBuilderConfigSnapshot(attrs)) {
    return builderConfigParams(attrs as unknown as CakeBuilderConfig);
  }
  const out: Array<{ label: string; value: string }> = [];
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (s(attrs.filling)) out.push({ label: "Начинка", value: s(attrs.filling) });
  if (s(attrs.coating)) out.push({ label: "Покрытие", value: s(attrs.coating) });
  if (s(attrs.decoration)) out.push({ label: "Декор", value: s(attrs.decoration) });
  if (s(attrs.inscription)) out.push({ label: "Надпись", value: s(attrs.inscription) });
  return out;
}

function CheckoutSuccessContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const orderId = searchParams.get("orderId") || "";

  const [order, setOrder] = useState<SuccessOrder | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [markingSent, setMarkingSent] = useState(false);
  const [settlement, setSettlement] = useState<SettlementState | null>(null);

  const loadOrder = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!orderId) {
        setLoadError("Не указан номер заказа в адресе страницы");
        setLoading(false);
        return;
      }
      // P1.1: polling-обновления — тихие (без спиннера каждые 4 с)
      if (!opts?.silent) setLoading(true);
      try {
        const headers = await getSessionAuthHeaders();
        const res = await csrfFetch(`/api/orders/${encodeURIComponent(orderId)}`, { headers });
        if (res.status === 401) {
          setLoadError("Войдите в аккаунт, чтобы увидеть заказ");
          return;
        }
        if (!res.ok) {
          setLoadError("Заказ не найден");
          return;
        }
        const data = (await res.json()) as { order?: SuccessOrder };
        if (data.order) {
          setOrder(data.order);
          setLoadError(null);
          const settlementRes = await csrfFetch(`/api/orders/${encodeURIComponent(orderId)}/settlement`, { headers });
          if (settlementRes.ok) setSettlement(await settlementRes.json() as SettlementState);
        } else if (!opts?.silent) {
          setLoadError("Заказ не найден");
        }
      } catch {
        if (!opts?.silent) setLoadError("Не удалось загрузить заказ");
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [orderId]
  );

  useEffect(() => {
    void loadOrder();
  }, [loadOrder]);

  // Обновляем только пользовательские отметки, не пытаясь опрашивать банк.
  useEffect(() => {
    if (!orderId || settlement?.status === "seller_confirmed_received") return;
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      if (attempts > 12) {
        clearInterval(timer);
        return;
      }
      void loadOrder({ silent: true });
    }, 5000);
    return () => clearInterval(timer);
  }, [orderId, settlement?.status, loadOrder]);

  async function handleBuyerSent() {
    if (!orderId || markingSent) return;
    setMarkingSent(true);
    try {
      const headers = await getSessionAuthHeaders();
      const res = await csrfFetch(`/api/orders/${encodeURIComponent(orderId)}/settlement`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": `settlement:${orderId}:buyer_sent` },
        body: JSON.stringify({ action: "buyer_sent" }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        alert(data?.error || "Не удалось сохранить отметку");
        return;
      }
      await loadOrder({ silent: true });
    } catch {
      alert("Ошибка сети — попробуйте ещё раз");
    } finally {
      setMarkingSent(false);
    }
  }

  if (loading) {
    return (
      <div className="container mx-auto px-4 py-20 text-center">
        <Loader2 className="h-8 w-8 animate-spin mx-auto text-muted-foreground" />
        <p className="text-sm text-muted-foreground mt-3">Загружаем заказ…</p>
      </div>
    );
  }

  if (loadError || !order) {
    return (
      <div className="container mx-auto px-4 py-20 text-center max-w-md">
        <XCircle className="h-12 w-12 mx-auto text-muted-foreground" />
        <h1 className="font-display text-xl font-bold mt-4 mb-2">Заказ не найден</h1>
        <p className="text-sm text-muted-foreground mb-6">{loadError}</p>
        <Button onClick={() => router.push("/dashboard")}>В личный кабинет</Button>
      </div>
    );
  }

  const subtotal = order.subtotal ?? order.total;
  const deliveryCost = order.delivery_cost ?? 0;
  const discount = order.discount ?? 0;

  return (
    <div className="container mx-auto px-4 py-8 lg:py-12 max-w-2xl">
      <Card className="p-6 lg:p-8 space-y-5">
        <div className="flex items-start gap-3">
          {order.status === "CANCELLED" ? (
            <XCircle className="h-10 w-10 shrink-0 text-red-500" aria-hidden="true" />
          ) : (
            <Clock className="h-10 w-10 shrink-0 text-amber-500" aria-hidden="true" />
          )}
          <div className="min-w-0">
            <h1 className="font-display text-xl lg:text-2xl font-bold">
              {ORDER_STATUS_LABELS[order.status] || "Заказ оформлен"}
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Номер заказа: <span className="font-semibold text-foreground">{order.number}</span>
              {" "}· Расчёт: <span className="font-medium text-foreground">напрямую между покупателем и кондитером</span>
            </p>
            <div className="mt-3 rounded-lg border border-border bg-muted/40 p-3 text-sm">
              Переведите согласованную сумму кондитеру напрямую по СБП. Реквизиты и детали
              расчёта согласуйте с ним в чате. Conditera не принимает и не переводит деньги.
              Отметка об отправке — ваше заявление, а не банковское подтверждение.
            </div>
            {settlement?.status === "seller_confirmed_received" ? (
              <p className="mt-2 text-sm font-medium text-emerald-700">Кондитер подтвердил получение средств.</p>
            ) : settlement?.status === "buyer_marked_sent" ? (
              <p className="mt-2 text-sm text-muted-foreground">Вы отметили перевод отправленным. Ожидается подтверждение кондитера о фактическом получении.</p>
            ) : null}
          </div>
        </div>

        <Separator />

        {/* Состав заказа — с сервера (order_items, снапшот цен) */}
        <div className="space-y-2">
          <h2 className="text-sm font-semibold">Состав заказа</h2>
          {(order.items || []).map((item, idx) => {
            const params = itemParams(item);
            return (
              <div key={`${item.product_title}-${idx}`} className="flex gap-2 text-sm">
                <div className="flex-1 min-w-0">
                  <div className="font-medium truncate">{item.product_title}</div>
                  <div className="text-xs text-muted-foreground">
                    {item.quantity} × {formatCurrency(item.unit_price)}
                    {params.length > 0 && (
                      <span className="ml-1">
                        · {params.map((p) => `${p.label}: ${p.value}`).join(", ")}
                      </span>
                    )}
                  </div>
                </div>
                <div className="font-medium shrink-0 tnum">{formatCurrency(item.total)}</div>
              </div>
            );
          })}
          {(!order.items || order.items.length === 0) && (
            <p className="text-sm text-muted-foreground">Позиции заказа недоступны</p>
          )}
        </div>

        {/* Получение */}
        <div className="text-sm space-y-1">
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Получение</span>
            <span className="font-medium text-right">
              {order.delivery_type === "pickup" || order.delivery_type === "self_pickup"
                ? "Самовывоз"
                : "Доставка"}
              {order.delivery_date ? `, ${order.delivery_date}` : ""}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Адрес</span>
            <span className="font-medium text-right">
              {order.delivery_city || "—"}
              {order.delivery_address ? `, ${order.delivery_address}` : ""}
            </span>
          </div>
          {order.notes && (
            <div className="flex justify-between gap-2">
              <span className="text-muted-foreground">Комментарий</span>
              <span className="font-medium text-right">{order.notes}</span>
            </div>
          )}
        </div>

        <Separator />

        {/* Серверные суммы */}
        <div className="space-y-1.5 text-sm">
          <div className="flex justify-between text-muted-foreground">
            <span>Товары</span>
            <span className="tnum">{formatCurrency(subtotal)}</span>
          </div>
          <div className="flex justify-between text-muted-foreground">
            <span>Доставка</span>
            <span>{deliveryCost === 0 ? "Бесплатно" : formatCurrency(deliveryCost)}</span>
          </div>
          {discount > 0 && (
            <div className="flex justify-between text-emerald-600">
              <span>Скидка{order.promo_code ? ` (${order.promo_code})` : ""}</span>
              <span className="tnum">−{formatCurrency(discount)}</span>
            </div>
          )}
          <div className="flex justify-between font-semibold text-base pt-2 border-t">
            <span>Итого</span>
            <span className="tnum">{formatCurrency(order.total)}</span>
          </div>
        </div>

        {/* Действия */}
        <div className="flex flex-col sm:flex-row gap-2 pt-2">
          {settlement?.status !== "buyer_marked_sent" && settlement?.status !== "seller_confirmed_received" && (
            <Button onClick={handleBuyerSent} disabled={markingSent} className="flex-1">
              {markingSent ? (
                <Loader2 className="h-4 w-4 mr-1 animate-spin" />
              ) : (
                <CreditCard className="h-4 w-4 mr-1" />
              )}
              {markingSent ? "Сохраняем отметку…" : "Я отправил перевод"}
            </Button>
          )}
          <Button variant="outline" onClick={() => router.push("/dashboard")} className="flex-1">
            <PackageCheck className="h-4 w-4 mr-1" />
            Перейти к заказам
          </Button>
        </div>
      </Card>
    </div>
  );
}

export default function CheckoutSuccessPage() {
  return (
    <Suspense
      fallback={
        <div className="container mx-auto px-4 py-20 text-center">
          <Loader2 className="h-8 w-8 animate-spin mx-auto text-muted-foreground" />
        </div>
      }
    >
      <CheckoutSuccessContent />
    </Suspense>
  );
}
