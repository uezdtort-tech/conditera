"use client";

import { useState } from "react";
import { AlertTriangle, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { csrfFetch } from "@/lib/api-client";

export function ConfectionerNpdVerification() {
  const [inn, setInn] = useState("");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{ status: boolean; message: string; checkedAt?: string } | null>(null);

  const verify = async () => {
    const normalizedInn = inn.replace(/\s+/g, "");
    if (!/^\d{12}$/.test(normalizedInn)) {
      toast.error("Введите корректный 12-значный ИНН");
      return;
    }
    setChecking(true);
    setResult(null);
    try {
      const response = await csrfFetch("/api/npd/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ inn: normalizedInn }),
      });
      const payload = await response.json() as { status?: boolean; message?: string; error?: string; checkedAt?: string };
      if (!response.ok) throw new Error(payload.error || "Сервис ФНС временно недоступен");
      if (typeof payload.status !== "boolean") throw new Error("ФНС не вернула подтверждённый статус");
      setResult({
        status: payload.status,
        message: payload.message || (payload.status ? "Статус НПД подтверждён" : "Статус НПД не подтверждён"),
        checkedAt: payload.checkedAt,
      });
      if (payload.status) toast.success("ФНС подтвердила статус НПД");
      else toast.warning("ФНС не подтвердила статус НПД");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Не удалось выполнить проверку");
    } finally {
      setChecking(false);
    }
  };

  return (
    <Card className="p-4 space-y-3">
      <div>
        <h3 className="font-semibold flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-emerald-600" />
          Проверка статуса самозанятого в ФНС
        </h3>
        <p className="text-sm text-muted-foreground mt-1">
          Бесплатная проверка действующего статуса НПД на текущую дату. Для проверки нужен 12-значный ИНН.
        </p>
      </div>
      <div className="flex flex-col sm:flex-row gap-2">
        <Input
          value={inn}
          onChange={(event) => setInn(event.target.value.replace(/[^0-9\s]/g, ""))}
          inputMode="numeric"
          maxLength={14}
          placeholder="ИНН — 12 цифр"
          aria-label="ИНН самозанятого"
        />
        <Button onClick={verify} disabled={checking || inn.replace(/\s/g, "").length !== 12}>
          {checking ? "Проверяем..." : "Проверить в ФНС"}
        </Button>
      </div>
      {result && (
        <div
          className={`rounded-md p-3 text-sm ${result.status ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-900/20 dark:text-emerald-300" : "bg-amber-50 text-amber-800 dark:bg-amber-900/20 dark:text-amber-300"}`}
          role="status"
        >
          <div className="font-medium flex items-center gap-2">
            {result.status ? <ShieldCheck className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
            {result.status ? "Статус НПД подтверждён" : "Статус НПД не подтверждён"}
          </div>
          <p className="mt-1">{result.message}</p>
          {result.checkedAt && (
            <p className="mt-1 text-xs opacity-75">
              Проверено: {new Date(result.checkedAt).toLocaleString("ru-RU")}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
