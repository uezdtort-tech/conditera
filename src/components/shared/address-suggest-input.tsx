"use client";

import type React from "react";
import { useEffect, useId, useState } from "react";
import { MapPin, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { getSessionAuthHeaders } from "@/lib/api-client";

export interface AddressSuggestion {
  value: string;
  unrestricted_value: string;
  data: {
    postal_code?: string | null;
    region?: string | null;
    city?: string | null;
    settlement?: string | null;
    street?: string | null;
    house?: string | null;
    flat?: string | null;
    fias_id?: string | null;
    fias_level?: string | null;
    geo_lat?: string | null;
    geo_lon?: string | null;
    qc_geo?: string | null;
  };
}

interface AddressSuggestInputProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  onSelect?: (suggestion: AddressSuggestion) => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  required?: boolean;
  autoComplete?: string;
}

export function AddressSuggestInput({
  id,
  value,
  onChange,
  onSelect,
  placeholder = "Начните вводить адрес",
  className,
  disabled,
  required,
  autoComplete = "street-address",
}: AddressSuggestInputProps): React.JSX.Element {
  const generatedId = useId();
  const listId = `address-suggestions-${generatedId}`;
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    const query = value.trim();
    if (query.length < 3 || disabled) {
      setSuggestions([]);
      setIsLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setIsLoading(true);
      try {
        const headers = await getSessionAuthHeaders();
        const response = await fetch(`/api/address/suggest?q=${encodeURIComponent(query)}`, {
          method: "GET",
          headers,
          credentials: "include",
          signal: controller.signal,
        });
        if (!response.ok) {
          setSuggestions([]);
          return;
        }
        const payload = await response.json() as { suggestions?: AddressSuggestion[] };
        if (!controller.signal.aborted) {
          setSuggestions(Array.isArray(payload.suggestions) ? payload.suggestions : []);
          setIsOpen(true);
        }
      } catch {
        if (!controller.signal.aborted) setSuggestions([]);
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    }, 280);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [value, disabled]);

  return (
    <div className="relative">
      <div className="relative">
        <Input
          id={id}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setIsOpen(true);
          }}
          onFocus={() => {
            if (suggestions.length) setIsOpen(true);
          }}
          onBlur={() => { setTimeout(() => setIsOpen(false), 120); }}
          placeholder={placeholder}
          className={className}
          disabled={disabled}
          required={required}
          autoComplete={autoComplete}
          aria-autocomplete="list"
          aria-expanded={isOpen && suggestions.length > 0}
          aria-controls={listId}
        />
        {isLoading && <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-label="Поиск адреса" />}
      </div>
      {isOpen && suggestions.length > 0 && (
        <ul id={listId} role="listbox" className="absolute z-50 mt-1 max-h-64 w-full overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-lg">
          {suggestions.map((suggestion, index) => (
            <li key={suggestion.data.fias_id || `${suggestion.value}-${index}`} role="option" aria-selected={false}>
              <button
                type="button"
                className="flex w-full items-start gap-2 rounded-sm px-3 py-2 text-left text-sm hover:bg-accent focus:bg-accent"
                onMouseDown={(event) => event.preventDefault()}
                onClick={async () => {
                  let selected = suggestion;
                  // DaData asks for a second count=1 lookup using unrestricted_value
                  // after the person chooses a suggestion; this returns the resolved address fields.
                  try {
                    const headers = await getSessionAuthHeaders();
                    const response = await fetch(
                      `/api/address/suggest?q=${encodeURIComponent(suggestion.unrestricted_value || suggestion.value)}&resolve=1`,
                      { headers, credentials: "include" },
                    );
                    if (response.ok) {
                      const payload = await response.json() as { suggestions?: AddressSuggestion[] };
                      if (payload.suggestions?.[0]) selected = payload.suggestions[0];
                    }
                  } catch {
                    // The selected suggestion remains usable even if enrichment is temporarily unavailable.
                  }
                  onChange(selected.unrestricted_value || selected.value);
                  onSelect?.(selected);
                  setIsOpen(false);
                  setSuggestions([]);
                }}
              >
                <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="block">{suggestion.value}</span>
                  {suggestion.data.postal_code && <span className="block text-xs text-muted-foreground">Индекс: {suggestion.data.postal_code}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-xs text-muted-foreground">Адресные подсказки DaData доступны для адресов в России. Можно также ввести адрес вручную.</p>
    </div>
  );
}
