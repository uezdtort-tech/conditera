"use client";

import { Card } from "@/components/ui/card";
import { CheckCircle2, MessageCircle, ShieldCheck } from "lucide-react";

export function ConfectionerPaymentTab({ confectionerId: _confectionerId }: { confectionerId: string }) {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="font-display text-2xl font-bold">Прямой расчёт сторон</h1>
        <p className="text-sm text-muted-foreground mt-1">
          На первом этапе покупатель рассчитывается с вами напрямую. Conditera не является
          платёжным посредником и не управляет денежными средствами.
        </p>
      </div>
      <Card className="p-5 space-y-4">
        <div className="flex items-start gap-3">
          <MessageCircle className="h-5 w-5 text-primary mt-0.5" />
          <div>
            <h2 className="font-semibold">Согласуйте реквизиты в чате</h2>
            <p className="text-sm text-muted-foreground">
              После оформления заказа сообщите покупателю удобный способ прямого расчёта.
              Для первого этапа предусмотрен перевод по СБП непосредственно вам.
            </p>
          </div>
        </div>
        <div className="flex items-start gap-3">
          <CheckCircle2 className="h-5 w-5 text-primary mt-0.5" />
          <div>
            <h2 className="font-semibold">Подтверждайте только фактическое получение</h2>
            <p className="text-sm text-muted-foreground">
              В карточке заказа есть отдельное действие «Получил СБП — принять».
              Нажимайте его только после того, как самостоятельно увидели поступление средств в своём банке.
            </p>
          </div>
        </div>
        <div className="flex items-start gap-3">
          <ShieldCheck className="h-5 w-5 text-primary mt-0.5" />
          <div>
            <h2 className="font-semibold">Что фиксирует Conditera</h2>
            <p className="text-sm text-muted-foreground">
              Сервис сохраняет, кто и когда отметил отправку или получение, и использует это
              как условие перехода заказа к производству. Эти отметки не являются банковской
              проверкой. Conditera не принимает, не хранит, не переводит и не возвращает деньги.
            </p>
          </div>
        </div>
      </Card>
    </div>
  );
}
