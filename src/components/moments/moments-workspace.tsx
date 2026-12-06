"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent, type JSX } from "react";
import Link from "next/link";
import { CalendarHeart, Plus, Trash2, Loader2, ShieldCheck, ArrowLeft, Repeat2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { getCsrfToken, getSessionAuthHeaders } from "@/lib/api-client";

type Moment = {
  id: string;
  title: string;
  occasion_key: string;
  person_label: string | null;
  relationship_key: string | null;
  event_date: string;
  repeat_yearly: boolean;
  status: "planned" | "completed" | "archived";
};

const OCCASIONS = [
  ["birthday", "День рождения"],
  ["anniversary", "Годовщина"],
  ["family_gathering", "Семейная встреча"],
  ["wedding", "Свадьба"],
  ["friend_meeting", "Встреча с друзьями"],
  ["corporate", "Коллективное событие"],
  ["holiday", "Праздник"],
  ["other", "Другое"],
] as const;

const RELATIONSHIPS = [
  ["family", "Родные"],
  ["partner", "Любимый человек"],
  ["friend", "Друг или подруга"],
  ["colleague", "Коллега"],
  ["acquaintance", "Знакомый человек"],
  ["other", "Другое"],
] as const;

function nextOccurrence(moment: Moment): Date {
  const [year, month, day] = moment.event_date.split("-").map(Number);
  if (!moment.repeat_yearly) return new Date(year, month - 1, day, 12);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  const makeDate = (targetYear: number) => {
    const lastDay = new Date(targetYear, month, 0).getDate();
    return new Date(targetYear, month - 1, Math.min(day, lastDay), 12);
  };
  const thisYear = makeDate(now.getFullYear());
  return thisYear < today ? makeDate(now.getFullYear() + 1) : thisYear;
}

function daysUntil(date: Date): number {
  const today = new Date();
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const target = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((target - start) / 86_400_000);
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric" }).format(date);
}

function occasionLabel(key: string): string {
  return OCCASIONS.find(([value]) => value === key)?.[1] ?? "Событие";
}

function relationshipLabel(key: string | null): string {
  return RELATIONSHIPS.find(([value]) => value === key)?.[1] ?? "";
}

export function MomentsWorkspace(): JSX.Element {
  const [moments, setMoments] = useState<Moment[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [occasionKey, setOccasionKey] = useState("birthday");
  const [personLabel, setPersonLabel] = useState("");
  const [relationshipKey, setRelationshipKey] = useState("family");
  const [eventDate, setEventDate] = useState("");
  const [repeatYearly, setRepeatYearly] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const headers = await getSessionAuthHeaders();
      const response = await fetch("/api/moments", { headers, credentials: "include" });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || "Не удалось загрузить события");
      setMoments(Array.isArray(body?.data) ? body.data : []);
    } catch (error) {
      toast.error("Личный календарь недоступен", {
        description: error instanceof Error ? error.message : "Ошибка загрузки",
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const sortedMoments = useMemo(() => moments
    .filter((moment) => moment.status !== "archived")
    .map((moment) => ({ ...moment, nextDate: nextOccurrence(moment) }))
    .sort((a, b) => {
      const aDays = daysUntil(a.nextDate);
      const bDays = daysUntil(b.nextDate);
      if ((aDays < 0) !== (bDays < 0)) return aDays < 0 ? 1 : -1;
      return a.nextDate.getTime() - b.nextDate.getTime();
    }), [moments]);

  async function createMoment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim() || !eventDate || saving) return;
    setSaving(true);
    try {
      const headers = await getSessionAuthHeaders(await getCsrfToken());
      const response = await fetch("/api/moments", {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({
          title: title.trim(),
          occasionKey,
          personLabel: personLabel.trim() || null,
          relationshipKey: personLabel.trim() ? relationshipKey : null,
          eventDate,
          repeatYearly,
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || "Не удалось сохранить событие");
      setMoments((current) => [...current, body.data as Moment]);
      // Записываем только факт использования календаря; содержимое события не передаётся.
      void fetch("/api/adaptive/events", {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({ eventType: "feature_used", contextKey: "calendar" }),
      }).catch(() => undefined);
      setTitle("");
      setPersonLabel("");
      setEventDate("");
      setRepeatYearly(false);
      toast.success("Событие добавлено в ваш календарь");
    } catch (error) {
      toast.error("Не удалось добавить событие", {
        description: error instanceof Error ? error.message : "Ошибка сохранения",
      });
    } finally {
      setSaving(false);
    }
  }

  async function deleteMoment(id: string) {
    if (deleting) return;
    setDeleting(id);
    try {
      const headers = await getSessionAuthHeaders(await getCsrfToken());
      const response = await fetch("/api/moments", {
        method: "DELETE",
        headers,
        credentials: "include",
        body: JSON.stringify({ id }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || "Не удалось удалить событие");
      setMoments((current) => current.filter((moment) => moment.id !== id));
      toast.success("Событие удалено");
    } catch (error) {
      toast.error("Не удалось удалить событие", {
        description: error instanceof Error ? error.message : "Ошибка удаления",
      });
    } finally {
      setDeleting(null);
    }
  }

  return (
    <main className="min-h-screen bg-background">
      <div className="container mx-auto max-w-6xl px-4 py-8 sm:py-12">
        <Link href="/dashboard" className="mb-6 inline-flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground">
          <ArrowLeft className="h-4 w-4" /> В личный кабинет
        </Link>

        <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="mb-3 inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <CalendarHeart className="h-5 w-5" />
            </div>
            <h1 className="font-display text-3xl font-semibold tracking-tight sm:text-4xl">Моменты, которые важны</h1>
            <p className="mt-2 max-w-2xl text-sm text-muted-foreground sm:text-base">
              Сохраняйте важные даты и поводы, чтобы заранее подготовить внимание, встречу или праздник.
            </p>
          </div>
          <div className="inline-flex items-center gap-2 rounded-full border bg-card px-3 py-2 text-xs text-muted-foreground">
            <ShieldCheck className="h-4 w-4 text-primary" /> Видно только вам
          </div>
        </div>

        <div className="grid gap-6 lg:grid-cols-[minmax(280px,0.85fr)_minmax(0,1.4fr)]">
          <section className="h-fit rounded-2xl border bg-card p-5 shadow-sm sm:p-6">
            <div className="mb-5 flex items-center gap-2">
              <Plus className="h-4 w-4 text-primary" />
              <h2 className="text-lg font-semibold">Добавить событие</h2>
            </div>
            <form onSubmit={createMoment} className="space-y-4">
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Что предстоит?</span>
                <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} required placeholder="Например, юбилей мамы" className="h-11 w-full rounded-lg border bg-background px-3 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/15" />
              </label>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Повод</span>
                <select value={occasionKey} onChange={(event) => setOccasionKey(event.target.value)} className="h-11 w-full rounded-lg border bg-background px-3 text-sm outline-none focus:border-primary">
                  {OCCASIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="col-span-2 block space-y-1.5">
                  <span className="text-sm font-medium">Для кого? <span className="font-normal text-muted-foreground">необязательно</span></span>
                  <input value={personLabel} onChange={(event) => setPersonLabel(event.target.value)} maxLength={80} placeholder="Например, мама" className="h-11 w-full rounded-lg border bg-background px-3 text-sm outline-none focus:border-primary" />
                </label>
                {personLabel.trim() && (
                  <label className="col-span-2 block space-y-1.5">
                    <span className="text-sm font-medium">Кем вам приходится этот человек?</span>
                    <select value={relationshipKey} onChange={(event) => setRelationshipKey(event.target.value)} className="h-11 w-full rounded-lg border bg-background px-3 text-sm outline-none focus:border-primary">
                      {RELATIONSHIPS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                )}
              </div>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Дата</span>
                <input type="date" value={eventDate} onChange={(event) => setEventDate(event.target.value)} required className="h-11 w-full rounded-lg border bg-background px-3 text-sm outline-none focus:border-primary" />
              </label>
              <label className="flex cursor-pointer items-center gap-2 rounded-lg border p-3 text-sm">
                <input type="checkbox" checked={repeatYearly} onChange={(event) => setRepeatYearly(event.target.checked)} className="h-4 w-4 accent-primary" />
                <span className="flex items-center gap-2"><Repeat2 className="h-4 w-4 text-muted-foreground" /> Повторять каждый год</span>
              </label>
              <Button type="submit" className="w-full" disabled={saving || !title.trim() || !eventDate}>
                {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
                Сохранить событие
              </Button>
            </form>
            <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
              Мы сохраняем только дату, повод и указанную вами подпись. Контакты, телефон и email других людей не запрашиваются.
            </p>
          </section>

          <section className="min-w-0">
            <div className="mb-4 flex items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">Ваш календарь</h2>
                <p className="text-sm text-muted-foreground">Ближайшие поводы и памятные даты</p>
              </div>
              <span className="rounded-full bg-muted px-3 py-1 text-xs tabular-nums text-muted-foreground">{sortedMoments.length}</span>
            </div>

            {loading ? (
              <div className="rounded-2xl border bg-card p-6 text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" /> Загружаем события…</div>
            ) : sortedMoments.length === 0 ? (
              <div className="rounded-2xl border border-dashed bg-card/60 px-6 py-12 text-center">
                <CalendarHeart className="mx-auto h-9 w-9 text-muted-foreground/60" />
                <h3 className="mt-3 font-medium">Пока здесь нет событий</h3>
                <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">Добавьте первую важную дату — и постепенно соберите личный календарь поводов для внимания.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {sortedMoments.map((moment) => {
                  const remaining = daysUntil(moment.nextDate);
                  return (
                    <article key={moment.id} className="flex flex-col gap-3 rounded-2xl border bg-card p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between sm:p-5">
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-xl bg-primary/10 text-primary">
                          <span className="text-lg font-semibold leading-none">{moment.nextDate.getDate()}</span>
                          <span className="mt-0.5 text-[9px] uppercase">{new Intl.DateTimeFormat("ru-RU", { month: "short" }).format(moment.nextDate).replace(".", "")}</span>
                        </div>
                        <div className="min-w-0">
                          <h3 className="font-semibold">{moment.title}</h3>
                          <p className="mt-0.5 text-xs text-muted-foreground">{occasionLabel(moment.occasion_key)}{moment.person_label ? ` · ${moment.person_label}` : ""}{moment.relationship_key ? ` · ${relationshipLabel(moment.relationship_key)}` : ""}</p>
                          <p className="mt-1 text-xs text-muted-foreground">{formatDate(moment.nextDate)}{moment.repeat_yearly ? " · ежегодно" : ""}</p>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-3 sm:justify-end">
                        <span className="text-sm font-medium text-primary">{remaining === 0 ? "Сегодня" : remaining === 1 ? "Завтра" : remaining > 1 ? `Через ${remaining} дн.` : "Дата прошла"}</span>
                        <Button type="button" variant="ghost" size="icon" aria-label={`Удалить событие: ${moment.title}`} disabled={deleting === moment.id} onClick={() => void deleteMoment(moment.id)}>
                          {deleting === moment.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                        </Button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
