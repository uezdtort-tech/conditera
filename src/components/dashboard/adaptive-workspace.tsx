"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { JSX } from "react";
import { Sparkles, Plus, X, LayoutDashboard, ShieldCheck, Loader2, WandSparkles } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { getCsrfToken, getSessionAuthHeaders } from "@/lib/api-client";
import { toast } from "sonner";

type Widget = { key: string; title: string; description: string; href?: string };
type Suggestion = Widget & { reason: string };

const REASON_LABELS: Record<string, string> = {
  catalog_cakes: "вы часто просматривали торты",
  cake_design: "вы неоднократно обсуждали оформление и декор",
  event_planning: "вы несколько раз планировали событие",
  gift_ideas: "вы возвращались к поиску идей подарков",
  important_dates: "вы интересовались важными датами",
  family_event: "вы планировали семейные события",
  celebration: "вы обсуждали организацию праздника",
  budget: "вы неоднократно обсуждали бюджет",
  pricing: "вы часто рассчитывали стоимость",
  production: "вы возвращались к вопросам производства",
  ingredients: "вы интересовались ингредиентами",
};
type AdaptiveState = {
  profile: { personalizationEnabled: boolean; widgets: Widget[] };
  suggestions: Suggestion[];
  signals: { trackedInLast30Days: number };
};

async function requestProfile(role: "CUSTOMER" | "CONFECTIONER"): Promise<AdaptiveState> {
  const headers = await getSessionAuthHeaders();
  const response = await fetch(`/api/adaptive/profile?role=${role}`, { headers, credentials: "include" });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || "Не удалось загрузить адаптивное пространство");
  return body as AdaptiveState;
}

export function AdaptiveWorkspace({ role }: { role: "CUSTOMER" | "CONFECTIONER" }): JSX.Element | null {
  const [state, setState] = useState<AdaptiveState | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setState(await requestProfile(role));
    } catch (error) {
      toast.error("Адаптивное пространство пока недоступно", {
        description: error instanceof Error ? error.message : "Ошибка загрузки",
      });
    } finally {
      setLoading(false);
    }
  }, [role]);

  useEffect(() => { void refresh(); }, [refresh]);

  const mutate = useCallback(async (action: string, extra: Record<string, string> = {}) => {
    setPending(action + (extra.widget ?? ""));
    try {
      const csrf = await getCsrfToken();
      const headers = await getSessionAuthHeaders(csrf);
      const response = await fetch("/api/adaptive/profile", {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({ action, role, ...extra }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || "Не удалось обновить пространство");
      setState(body as AdaptiveState);
      if (action === "enable") toast.success("Персонализация включена");
      if (action === "disable") toast.success("Персонализация отключена");
      if (action === "accept_suggestion") toast.success("Инструмент добавлен в ваше пространство");
      if (action === "dismiss_suggestion") toast.success("Больше не будем предлагать этот инструмент");
      if (action === "remove_widget") toast.success("Инструмент удалён");
    } catch (error) {
      toast.error("Изменение не сохранено", {
        description: error instanceof Error ? error.message : "Ошибка запроса",
      });
    } finally {
      setPending(null);
    }
  }, []);

  if (loading && !state) {
    return <Card className="mb-6 p-5" aria-busy="true"><div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Загружаем ваше адаптивное пространство…</div></Card>;
  }
  if (!state) return null;

  return (
    <Card className="mb-6 overflow-hidden border-primary/15">
      <div className="bg-gradient-to-br from-primary/10 via-background to-background p-5 sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <WandSparkles className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-semibold">Ваше адаптивное пространство</h2>
                <span className="rounded-full border px-2 py-0.5 text-[10px] font-medium text-muted-foreground">Бета</span>
              </div>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                Conditera может предлагать полезные инструменты на основе тем, которые вы изучаете и функций, которыми пользуетесь. Решение об изменениях всегда остаётся за вами.
              </p>
            </div>
          </div>
          {state.profile.personalizationEnabled ? (
            <Button size="sm" variant="outline" disabled={pending === "disable"} onClick={() => void mutate("disable")}>
              {pending === "disable" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ShieldCheck className="mr-2 h-4 w-4" />}
              Отключить
            </Button>
          ) : (
            <Button size="sm" disabled={pending === "enable"} onClick={() => void mutate("enable")}>
              {pending === "enable" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}
              Включить персонализацию
            </Button>
          )}
        </div>

        {!state.profile.personalizationEnabled ? (
          <div className="mt-5 rounded-xl border border-dashed bg-background/70 p-4">
            <div className="flex items-start gap-3">
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
              <div className="text-sm">
                <p className="font-medium">По умолчанию наблюдение выключено</p>
                <p className="mt-1 text-muted-foreground">До вашего согласия система не записывает сигналы интересов. При включении сохраняются только обезличенные категории действий — не поисковые фразы, не тексты диалогов и не платёжные данные. Настройку можно отключить в любой момент.</p>
              </div>
            </div>
            {state.signals.trackedInLast30Days > 0 && (
              <Button size="sm" variant="ghost" className="mt-2 h-8 px-2 text-xs text-muted-foreground" disabled={pending === "clear_history"} onClick={() => {
                if (window.confirm("Удалить сохранённую историю интересов? Это действие нельзя отменить.")) void mutate("clear_history");
              }}>
                Очистить историю интересов
              </Button>
            )}
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <ShieldCheck className="h-4 w-4" />
              Персонализация включена · сигналов за 30 дней: {state.signals.trackedInLast30Days}
            </div>
            {state.signals.trackedInLast30Days > 0 && (
              <Button
                size="sm"
                variant="ghost"
                className="h-8 px-2 text-xs text-muted-foreground"
                disabled={pending === "clear_history"}
                onClick={() => {
                  if (window.confirm("Удалить сохранённую историю интересов? Это действие нельзя отменить.")) {
                    void mutate("clear_history");
                  }
                }}
              >
                Очистить историю интересов
              </Button>
            )}

            {state.profile.widgets.length > 0 && (
              <section>
                <div className="mb-2 flex items-center gap-2 text-sm font-semibold"><LayoutDashboard className="h-4 w-4" /> Ваши инструменты</div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {state.profile.widgets.map((widget) => (
                    <div key={widget.key} className="rounded-xl border bg-background p-4">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-sm font-semibold">{widget.title}</p>
                        <button type="button" className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" aria-label={`Убрать ${widget.title}`} disabled={pending === "remove_widget" + widget.key} onClick={() => void mutate("remove_widget", { widget: widget.key })}>
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">{widget.description}</p>
                      {widget.href && (
                        <Link href={widget.href} className="mt-3 inline-flex items-center rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90">
                          Открыть инструмент
                        </Link>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {state.suggestions.length > 0 ? (
              <section>
                <div className="mb-2 flex items-center gap-2 text-sm font-semibold"><Sparkles className="h-4 w-4 text-primary" /> Может быть полезно</div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {state.suggestions.map((suggestion) => (
                    <div key={suggestion.key} className="rounded-xl border border-primary/15 bg-background p-4">
                      <p className="text-sm font-semibold">{suggestion.title}</p>
                      <p className="mt-1 text-xs text-muted-foreground">{suggestion.description}</p>
                      <p className="mt-2 text-[11px] text-primary/80">Предложено, потому что {REASON_LABELS[suggestion.reason] || "этот инструмент может быть полезен"}.</p>
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <Button size="sm" variant="outline" disabled={pending === "accept_suggestion" + suggestion.key} onClick={() => void mutate("accept_suggestion", { widget: suggestion.key })}>
                          <Plus className="mr-1 h-3.5 w-3.5" /> Добавить
                        </Button>
                        <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={pending === "dismiss_suggestion" + suggestion.key} onClick={() => void mutate("dismiss_suggestion", { widget: suggestion.key })}>
                          Не предлагать
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ) : (
              <div className="rounded-xl border border-dashed bg-background/60 p-4 text-sm text-muted-foreground">
                Пока недостаточно сигналов, чтобы предлагать новые инструменты. Задавайте вопросы помощнику и пользуйтесь разделами Conditera — предложения появятся, когда система заметит повторяющуюся задачу.
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
