"use client";

/**
 * brand-theme-applier.tsx — применяет бренд-настройки из опубликованного
 * документа site_settings (ключи brand_accent_color / brand_logo_url)
 * к документу: брендовый акцент применяется только в light theme;
 * тёмная палитра .dark остаётся управляемой токенами globals.css.
 *
 * Контракт: никогда не бросает, при null-значениях ничего не меняет
 * (системная тема остаётся). Логотип не трогается здесь — шапка читает
 * usePublishedBrand() напрямую.
 */

import { useEffect } from "react";
import { usePublishedBrand } from "@/hooks/use-published-cms";

/** Относительная светимость HEX (BT.601-приближение достаточно для контраста). */
function luminance(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

export function BrandThemeApplier() {
  const brand = usePublishedBrand();

  useEffect(() => {
    const root = document.documentElement;
    const styleId = "conditera-published-brand-light-palette";
    let paletteStyle = document.getElementById(styleId) as HTMLStyleElement | null;
    if (!brand.accentColor) {
      root.style.removeProperty("--cms-brand-accent");
      root.style.removeProperty("--cms-brand-primary-foreground");
      paletteStyle?.remove();
      return;
    }

    const accent = brand.accentColor;
    const fg = luminance(accent) > 0.55 ? "#0a0a0a" : "#ffffff";
    root.style.setProperty("--cms-brand-accent", accent);
    root.style.setProperty("--cms-brand-primary-foreground", fg);
    if (!paletteStyle) {
      paletteStyle = document.createElement("style");
      paletteStyle.id = styleId;
      document.head.appendChild(paletteStyle);
    }
    paletteStyle.textContent = `:root:not(.dark) {
      --primary: var(--cms-brand-accent);
      --primary-foreground: var(--cms-brand-primary-foreground);
      --ring: var(--cms-brand-accent);
      --sidebar-primary: var(--cms-brand-accent);
    }`;
  }, [brand.accentColor]);

  // Компонент ничего не рендерит — только side-effect применения темы.
  return null;
}
