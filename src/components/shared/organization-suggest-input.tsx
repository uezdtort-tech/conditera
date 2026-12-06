"use client";

import type React from "react";
import { useEffect, useId, useState } from "react";
import { Building2, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";

export interface OrganizationSuggestion {
  inn: string;
  ogrn?: string;
  kpp?: string;
  name: string;
  fullName?: string;
  opfShort?: string;
  status: string;
  managementName?: string;
  legalAddress?: string;
}

interface OrganizationSuggestInputProps {
  value: string;
  onChange: (value: string) => void;
  onSelect: (suggestion: OrganizationSuggestion) => void;
  placeholder?: string;
  maxLength?: number;
}

export function OrganizationSuggestInput({
  value,
  onChange,
  onSelect,
  placeholder = "ИНН организации или ИП",
  maxLength = 12,
}: OrganizationSuggestInputProps): React.JSX.Element {
  const listId = `organization-suggestions-${useId()}`;
  const [suggestions, setSuggestions] = useState<OrganizationSuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    const query = value.trim();
    if (query.length < 4) {
      setSuggestions([]);
      setIsLoading(false);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setIsLoading(true);
      try {
        const response = await fetch(`/api/organization/suggest?q=${encodeURIComponent(query)}`, {
          credentials: "include",
          signal: controller.signal,
        });
        if (!response.ok) {
          setSuggestions([]);
          return;
        }
        const payload = await response.json() as { suggestions?: OrganizationSuggestion[] };
        if (!controller.signal.aborted) {
          setSuggestions(Array.isArray(payload.suggestions) ? payload.suggestions : []);
          setIsOpen(true);
        }
      } catch {
        if (!controller.signal.aborted) setSuggestions([]);
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    }, 320);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [value]);

  return (
    <div className="relative">
      <div className="relative">
        <Input
          value={value}
          onChange={(event) => {
            onChange(event.target.value.replace(/\D/g, "").slice(0, maxLength));
            setIsOpen(true);
          }}
          onFocus={() => { if (suggestions.length) setIsOpen(true); }}
          onBlur={() => { setTimeout(() => setIsOpen(false), 120); }}
          placeholder={placeholder}
          inputMode="numeric"
          maxLength={maxLength}
          required
          aria-autocomplete="list"
          aria-expanded={isOpen && suggestions.length > 0}
          aria-controls={listId}
        />
        {isLoading && <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-label="Поиск организации" />}
      </div>
      {isOpen && suggestions.length > 0 && (
        <ul id={listId} role="listbox" className="absolute z-50 mt-1 max-h-64 w-full overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-lg">
          {suggestions.map((item) => (
            <li key={item.inn} role="option" aria-selected={false}>
              <button
                type="button"
                className="flex w-full items-start gap-2 rounded-sm px-3 py-2 text-left text-sm hover:bg-accent focus:bg-accent"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onSelect(item);
                  setIsOpen(false);
                  setSuggestions([]);
                }}
              >
                <Building2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="block font-medium">{item.name || item.fullName || "Организация"}</span>
                  <span className="block text-xs text-muted-foreground">ИНН {item.inn}{item.opfShort ? ` · ${item.opfShort}` : ""} · {item.status === "ACTIVE" ? "действует" : item.status}</span>
                  {item.legalAddress && <span className="block truncate text-xs text-muted-foreground">{item.legalAddress}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
