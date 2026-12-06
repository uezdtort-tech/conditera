"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "@/lib/store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MapPin, Navigation, Search, Check, Loader2, X, Star, Plus } from "lucide-react";
import { csrfFetch } from "@/lib/api-client";
import { toast } from "sonner";
import type { City, StoredCity } from "@/types/city";

const STORAGE_KEYS = {
  id: "selected_city_id",
  name: "selected_city_name",
  slug: "selected_city_slug",
};
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
type CityPreference = { city: City; isFavorite: boolean; includeInSearch: boolean };

function readStoredCity(): StoredCity | null {
  try {
    const name = localStorage.getItem(STORAGE_KEYS.name);
    const id = localStorage.getItem(STORAGE_KEYS.id);
    const slug = localStorage.getItem(STORAGE_KEYS.slug);
    if (!name || !slug) return null;
    return { id: id || slug, name, slug };
  } catch { return null; }
}

function persistCity(city: StoredCity) {
  try {
    const recent = JSON.parse(localStorage.getItem("selected_city_recent") || "[]") as StoredCity[];
    const next = [city, ...recent.filter((item) => item.slug !== city.slug)].slice(0, 5);
    localStorage.setItem("selected_city_recent", JSON.stringify(next));
    localStorage.setItem(STORAGE_KEYS.id, city.id);
    localStorage.setItem(STORAGE_KEYS.name, city.name);
    localStorage.setItem(STORAGE_KEYS.slug, city.slug);
  } catch { /* Private browsing may disable storage; cookie remains best-effort. */ }
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${STORAGE_KEYS.id}=${encodeURIComponent(city.id)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax${secure}`;
  document.cookie = `${STORAGE_KEYS.name}=${encodeURIComponent(city.name)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax${secure}`;
  document.cookie = `${STORAGE_KEYS.slug}=${encodeURIComponent(city.slug)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax${secure}`;
}

export function LocationPicker() {
  const userCity = useAppStore((s) => s.userCity);
  const setUserCity = useAppStore((s) => s.setUserCity);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [majorCities, setMajorCities] = useState<City[]>([]);
  const [recentCities, setRecentCities] = useState<StoredCity[]>([]);
  const [results, setResults] = useState<City[]>([]);
  const [loading, setLoading] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [suggestedCity, setSuggestedCity] = useState<City | null>(null);
  const [cityPreferences, setCityPreferences] = useState<Record<string, CityPreference>>({});
  const [initialized, setInitialized] = useState(false);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applyCity = useCallback((city: Pick<City, "id" | "name" | "slug">, source: "manual" | "geo" | "ip") => {
    persistCity(city);
    try { setRecentCities(JSON.parse(localStorage.getItem("selected_city_recent") || "[]")); } catch { setRecentCities([]); }
    setUserCity(city.name);
    setSuggestedCity(null);
    setOpen(false);
    setQuery("");
    toast.success(source === "manual" ? `Город изменён на ${city.name}` : `Город подтверждён: ${city.name}`);
  }, [setUserCity]);

  const detectAutomatically = useCallback(async (silent = false) => {
    setDetecting(true);
    try {
      let detected: City | null = null;
      if (typeof navigator !== "undefined" && "geolocation" in navigator) {
        try {
          const position = await new Promise<GeolocationPosition>((resolve, reject) =>
            navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: false, timeout: 5000, maximumAge: 300000 })
          );
          const response = await fetch("/api/geo/reverse", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ latitude: position.coords.latitude, longitude: position.coords.longitude }),
          });
          if (response.ok) {
            const payload = await response.json();
            detected = payload.data?.city ?? null;
          }
        } catch { /* Permission denied, timeout, or reverse lookup failure: continue with IP. */ }
      }
      let source: "geo" | "ip" = "geo";
      if (!detected) {
        source = "ip";
        const response = await fetch("/api/geo/ip", { cache: "no-store" });
        if (response.ok) {
          const payload = await response.json();
          detected = payload.data?.city ?? null;
          if (!detected && payload.data?.fallback) {
            const fallbackResponse = await fetch(`/api/cities/search?q=${encodeURIComponent(payload.data.fallback.name)}&limit=1`);
            if (fallbackResponse.ok) detected = (await fallbackResponse.json()).data?.[0] ?? null;
          }
        }
      }
      if (detected) {
        if (silent) setSuggestedCity(detected);
        else applyCity(detected, source);
      } else if (!silent) {
        toast.error("Не удалось определить город. Выберите его вручную.");
      }
    } catch {
      if (!silent) toast.error("Не удалось определить город. Проверьте подключение или выберите город вручную.");
    } finally { setDetecting(false); }
  }, [applyCity]);

  useEffect(() => {
    let cancelled = false;
    try { setRecentCities(JSON.parse(localStorage.getItem("selected_city_recent") || "[]")); } catch { setRecentCities([]); }
    const saved = readStoredCity();
    if (saved) {
      setUserCity(saved.name);
      setInitialized(true);
    } else {
      setInitialized(true);
      void detectAutomatically(true);
    }
    try {
      const local = JSON.parse(localStorage.getItem("conditera_city_preferences") || "{}") as Record<string, CityPreference>;
      setCityPreferences(local);
      useAppStore.setState({
        searchCities: Object.values(local).filter((item) => item.includeInSearch).map((item) => item.city.name),
        favoriteCities: Object.values(local).filter((item) => item.isFavorite).map((item) => item.city.name),
      });
    } catch { setCityPreferences({}); }
    fetch("/api/profile/locations", { cache: "no-store" })
      .then(async (response) => response.ok ? response.json() : null)
      .then((payload) => {
        if (cancelled || !Array.isArray(payload?.locations)) return;
        const saved: Record<string, CityPreference> = {};
        for (const item of payload.locations) {
          if (item?.city?.id) saved[item.city.id] = {
            city: item.city,
            isFavorite: Boolean(item.isFavorite),
            includeInSearch: Boolean(item.includeInSearch),
          };
        }
        setCityPreferences(saved);
        useAppStore.setState({
          searchCities: Object.values(saved).filter((item) => item.includeInSearch).map((item) => item.city.name),
          favoriteCities: Object.values(saved).filter((item) => item.isFavorite).map((item) => item.city.name),
        });
        try { localStorage.setItem("conditera_city_preferences", JSON.stringify(saved)); } catch { /* storage optional */ }
      })
      .catch(() => undefined);
    fetch("/api/cities/major")
      .then((r) => r.ok ? r.json() : Promise.reject())
      .then((payload) => { if (!cancelled) setMajorCities(Array.isArray(payload.data) ? payload.data : []); })
      .catch(() => { if (!cancelled) setMajorCities([]); });
    return () => { cancelled = true; };
  }, [detectAutomatically, setUserCity]);

  useEffect(() => {
    if (debounce.current) clearTimeout(debounce.current);
    const value = query.trim();
    if (value.length < 2) { setResults([]); setLoading(false); return; }
    setLoading(true);
    debounce.current = setTimeout(async () => {
      try {
        const response = await fetch(`/api/cities/search?q=${encodeURIComponent(value)}&limit=12`);
        const payload = await response.json();
        setResults(response.ok && Array.isArray(payload.data) ? payload.data : []);
      } catch { setResults([]); }
      finally { setLoading(false); }
    }, 180);
    return () => { if (debounce.current) clearTimeout(debounce.current); };
  }, [query]);

  const saveCityPreference = useCallback(async (city: City, kind: "favorite" | "search") => {
    const current = cityPreferences[city.id] ?? { city, isFavorite: false, includeInSearch: false };
    const next = {
      city,
      isFavorite: kind === "favorite" ? !current.isFavorite : current.isFavorite,
      includeInSearch: kind === "search" ? !current.includeInSearch : current.includeInSearch,
    };
    setCityPreferences((previous) => {
      const updated = { ...previous };
      if (!next.isFavorite && !next.includeInSearch) delete updated[city.id];
      else updated[city.id] = next;
      const searchCities = Object.values(updated)
        .filter((item) => item.includeInSearch)
        .map((item) => item.city.name);
      const favoriteCities = Object.values(updated)
        .filter((item) => item.isFavorite)
        .map((item) => item.city.name);
      useAppStore.setState({ searchCities, favoriteCities });
      try { localStorage.setItem("conditera_city_preferences", JSON.stringify(updated)); } catch { /* storage optional */ }
      return updated;
    });

    try {
      const response = await csrfFetch("/api/profile/locations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cityId: city.id,
          isFavorite: next.isFavorite,
          includeInSearch: next.includeInSearch,
        }),
      });
      if (!response.ok && response.status !== 401) {
        toast.error("Не удалось синхронизировать локацию с профилем. Она сохранена на этом устройстве.");
      }
    } catch {
      // Локальная копия остаётся доступна, даже если профиль временно недоступен.
    }
  }, [cityPreferences]);

  const normalizedQuery = query.trim().toLocaleLowerCase("ru-RU");
  const localMatches = normalizedQuery.length >= 2
    ? majorCities.filter((city) => `${city.name} ${city.region ?? ""}`.toLocaleLowerCase("ru-RU").includes(normalizedQuery))
    : [];
  // Популярные города остаются доступны даже при временной ошибке API поиска.
  const currentList = normalizedQuery.length >= 2
    ? (results.length > 0 ? results : localMatches)
    : majorCities;
  const title = useMemo(() => query.trim().length >= 2 ? "Результаты поиска" : "Популярные города", [query]);

  return (
    <div className="relative flex items-center">
      <Button
        type="button" variant="ghost" size="sm"
        className="h-9 max-w-[150px] gap-1.5 px-2 text-sm text-muted-foreground hover:text-foreground sm:max-w-[180px]"
        onClick={() => setOpen(true)}
        aria-label={userCity ? `Выбранный город: ${userCity}. Изменить город` : "Выбрать город"}
      >
        <MapPin className="h-4 w-4 shrink-0 text-primary" />
        <span className="hidden max-w-[125px] truncate lg:inline">{initialized ? userCity || "Выберите город" : "Определяем…"}</span>
        <span className="sr-only sm:hidden">{userCity || "Выберите город"}</span>
      </Button>

      {suggestedCity && (
        <div role="status" className="fixed left-4 right-4 top-20 z-[70] mx-auto w-auto max-w-[21rem] rounded-xl border bg-popover p-3 text-popover-foreground shadow-xl">
          <div className="text-sm font-medium">Ваш город — {suggestedCity.name}?</div>
          <div className="mt-2 flex gap-2">
            <Button size="sm" className="flex-1" onClick={() => applyCity(suggestedCity, "geo")}>Да, всё верно</Button>
            <Button size="sm" variant="outline" className="flex-1" onClick={() => { setSuggestedCity(null); setOpen(true); }}>Выбрать другой</Button>
          </div>
          <button type="button" onClick={() => setSuggestedCity(null)} className="absolute right-2 top-2 rounded p-1 text-muted-foreground hover:bg-accent" aria-label="Закрыть предложение"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}

      <Dialog open={open} onOpenChange={(nextOpen) => { setOpen(nextOpen); if (!nextOpen) setQuery(""); }}>
        <DialogContent className="top-auto bottom-0 max-h-[85dvh] w-full max-w-none translate-y-0 rounded-t-2xl rounded-b-none p-0 sm:top-1/2 sm:bottom-auto sm:max-w-md sm:-translate-y-1/2 sm:rounded-xl">
          <DialogHeader className="border-b px-4 pb-3 pt-5 text-left sm:px-5">
            <DialogTitle>Выберите город</DialogTitle>
            <DialogDescription>Покажем кондитеров и предложения, доступные в вашем городе</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 px-4 py-4 sm:px-5">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Название города или региона" className="h-11 pl-9" aria-label="Поиск города" />
              {loading && <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" />}
            </div>
            <Button type="button" variant="outline" className="h-10 w-full justify-start gap-2" disabled={detecting} onClick={() => void detectAutomatically(false)}>
              {detecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Navigation className="h-4 w-4" />}
              Определить автоматически
            </Button>
            <div className="max-h-[42dvh] space-y-1 overflow-y-auto overscroll-contain pb-2">
              {Object.values(cityPreferences).some((item) => item.isFavorite) && (
                <>
                  <div className="px-2 py-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Избранные города</div>
                  {Object.values(cityPreferences).filter((item) => item.isFavorite).map(({ city }) => (
                    <div key={city.id} className="flex items-center gap-1 rounded-lg px-1 hover:bg-accent/60">
                      <button type="button" onClick={() => applyCity(city, "manual")} className="min-h-10 min-w-0 flex-1 truncate px-2 text-left text-sm">{city.name}</button>
                      <button type="button" onClick={() => void saveCityPreference(city, "favorite")} className="rounded-md p-2 text-amber-500 hover:bg-accent" aria-label={`Убрать ${city.name} из избранного`}><Star className="h-4 w-4 fill-current" /></button>
                    </div>
                  ))}
                </>
              )}
              {Object.values(cityPreferences).some((item) => item.includeInSearch) && (
                <>
                  <div className="px-2 py-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Локации поиска</div>
                  {Object.values(cityPreferences).filter((item) => item.includeInSearch).map(({ city }) => (
                    <div key={city.id} className="flex items-center gap-1 rounded-lg px-1 hover:bg-accent/60">
                      <span className="min-w-0 flex-1 truncate px-2 text-sm">{city.name}</span>
                      <button type="button" onClick={() => void saveCityPreference(city, "search")} className="rounded-md p-2 text-primary hover:bg-accent" aria-label={`Убрать ${city.name} из поиска`}><X className="h-4 w-4" /></button>
                    </div>
                  ))}
                </>
              )}
              {query.trim().length < 2 && recentCities.length > 0 && (
                <>
                  <div className="px-2 py-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Недавно выбранные</div>
                  {recentCities.map((city) => <button key={city.slug} type="button" onClick={() => applyCity({ id: city.id, name: city.name, slug: city.slug }, "manual")} className="flex min-h-10 w-full items-center rounded-lg px-3 text-left text-sm hover:bg-accent">{city.name}</button>)}
                </>
              )}
              <div className="px-2 py-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</div>
              {currentList.map((city) => {
                const preference = cityPreferences[city.id];
                return (
                  <div key={city.id} className="flex items-center gap-1 rounded-lg px-1 hover:bg-accent/60">
                    <button type="button" onClick={() => applyCity(city, "manual")}
                      className="flex min-h-11 min-w-0 flex-1 items-center justify-between rounded-lg px-2 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-current={userCity === city.name ? "true" : undefined}>
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{city.name}</span>
                        {city.region && city.region !== city.name && <span className="block truncate text-xs text-muted-foreground">{city.region}</span>}
                      </span>
                      {userCity === city.name && <Check className="ml-2 h-4 w-4 shrink-0 text-primary" />}
                    </button>
                    <button type="button" onClick={() => void saveCityPreference(city, "favorite")}
                      className={`rounded-md p-2 hover:bg-accent ${preference?.isFavorite ? "text-amber-500" : "text-muted-foreground"}`}
                      aria-label={preference?.isFavorite ? `Убрать ${city.name} из избранного` : `Добавить ${city.name} в избранное`}>
                      <Star className={`h-4 w-4 ${preference?.isFavorite ? "fill-current" : ""}`} />
                    </button>
                    <button type="button" onClick={() => void saveCityPreference(city, "search")}
                      className={`rounded-md p-2 hover:bg-accent ${preference?.includeInSearch ? "text-primary" : "text-muted-foreground"}`}
                      aria-label={preference?.includeInSearch ? `Убрать ${city.name} из поиска` : `Добавить ${city.name} в поиск`}>
                      <Plus className={`h-4 w-4 ${preference?.includeInSearch ? "rotate-45" : ""}`} />
                    </button>
                  </div>
                );
              })}
              {!loading && query.trim().length >= 2 && currentList.length === 0 && <p className="px-3 py-5 text-center text-sm text-muted-foreground">Город не найден. Попробуйте другое написание.</p>}
              {query.trim().length < 2 && currentList.length === 0 && <p className="px-3 py-5 text-center text-sm text-muted-foreground">Список городов пока недоступен. Попробуйте поиск.</p>}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
