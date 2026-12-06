"use client";

import { useAppStore } from "@/lib/store";
import { useEffect } from "react";

const PALETTES = [
  { value: "berry", label: "Ягодная" },
  { value: "pistachio", label: "Фисташковая" },
  { value: "lavender", label: "Лавандовая" },
  { value: "citrus", label: "Цитрусовая" },
  { value: "ocean", label: "Морская" },
] as const;

export function ThemeToggle() {
  const theme = useAppStore((s) => s.theme);
  const palette = useAppStore((s) => s.palette);

  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && media.matches);
      root.classList.toggle("dark", dark);
      root.dataset.palette = palette;
      root.style.colorScheme = dark ? "dark" : "light";
    };
    apply();
    if (theme !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme, palette]);

  return (
    <div className="flex items-center gap-1.5" aria-label="Настройки оформления">
      <label className="sr-only" htmlFor="conditera-theme-mode">Режим оформления</label>
      <select
        id="conditera-theme-mode"
        value={theme}
        onChange={(event) => useAppStore.setState({ theme: event.target.value as "light" | "dark" | "system" })}
        className="h-9 max-w-[108px] rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <option value="light">Светлая</option>
        <option value="dark">Тёмная</option>
        <option value="system">Системная</option>
      </select>
      <label className="sr-only" htmlFor="conditera-theme-palette">Цветовая схема</label>
      <select
        id="conditera-theme-palette"
        value={palette}
        onChange={(event) => useAppStore.setState({ palette: event.target.value as typeof palette })}
        className="h-9 max-w-[126px] rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        {PALETTES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
      </select>
    </div>
  );
}
