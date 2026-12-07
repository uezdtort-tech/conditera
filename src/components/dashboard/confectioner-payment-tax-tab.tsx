"use client";

import { Card } from "@/components/ui/card";
import { CheckCircle2, MessageCircle, ShieldCheck, UserRound } from "lucide-react";

export function ConfectionerPaymentTaxTab({
  confectionerId: _confectionerId,
  legalStatus: _legalStatus,
  taxMode: _taxMode,
}: {
  confectionerId: string;
  legalStatus: string;
  taxMode: string;
}) {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="font-display text-2xl font-bold">Расчёты и личная ответственность</h1>
        <p className="text-sm text-muted-foreground mt-1">
          На первом этапе Conditera предоставляет инструменты заказа и коммуникации,
          но не участвует в денежных расчётах пользователей.
        </p>
      </div>
      <Card className="p-5 space-y-4">
        <div className="flex items-start gap-3">
          <MessageCircle className="h-5 w-5 text-primary mt-0.5" />
          <div>
            <h2 className="font-semibold">Прямой расчёт по СБП</h2>
            <p className="text-sm text-muted-foreground">
              Покупатель переводит согласованную сумму непосредственно кондитеру.
              Реквизиты стороны согласуют в чате. Conditera не принимает, не хранит,
              не переводит и не возвращает деньги.
            </p>
          </div>
        </div>
        <div className="flex items-start gap-3">
          <CheckCircle2 className="h-5 w-5 text-primary mt-0.5" />
          <div>
            <h2 className="font-semibold">Подтверждение получения</h2>
            <p className="text-sm text-muted-foreground">
              Кондитер вручную отмечает получение только после самостоятельной проверки
              поступления средств в своём банке. Отметка Conditera не является банковской проверкой.
            </p>
          </div>
        </div>
        <div className="flex items-start gap-3">
          <UserRound className="h-5 w-5 text-primary mt-0.5" />
          <div>
            <h2 className="font-semibold">Налоговые и иные обязанности</h2>
            <p className="text-sm text-muted-foreground">
              Пользователь самостоятельно определяет применимый к нему статус и исполняет
              установленные законом обязанности. Conditera не рассчитывает, не удерживает
              и не перечисляет налоги, не оформляет отчётность от имени пользователя.
              Этот экран не является проверкой налогового статуса или юридической консультацией.
            </p>
          </div>
        </div>
        <div className="flex items-start gap-3">
          <ShieldCheck className="h-5 w-5 text-primary mt-0.5" />
          <div>
            <h2 className="font-semibold">История действий</h2>
            <p className="text-sm text-muted-foreground">
              Сервис хранит историю отметок участников и использует подтверждение кондитера
              как условие перехода заказа к производству. Денежные средства остаются вне
              платёжного контура Conditera.
            </p>
          </div>
        </div>
      </Card>
    </div>
  );
}
