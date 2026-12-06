"use client";

import { useMemo, type JSX } from "react";
import Link from "next/link";
import {
  AgentInterface,
  createTheme,
  openAIAdapter,
  openAIMessageFormat,
  type ChatLLM,
} from "@openuidev/react-ui";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { useAppStore } from "@/lib/store";
import { getCsrfToken, getSessionAuthHeaders } from "@/lib/api-client";

const conditeraOpenUITheme = createTheme({
  interactiveAccentDefault: "#963b5d",
  background: "#fbf8f2",
  textNeutralPrimary: "#292624",
});

export function OpenUIAssistant(): JSX.Element {
  const user = useAppStore((state) => state.user);

  const llm = useMemo<ChatLLM>(() => ({
    send: async ({ messages, signal }) => {
      const csrfToken = await getCsrfToken();
      const headers = await getSessionAuthHeaders(csrfToken);
      return fetch("/api/ai-assistant/openui", {
        method: "POST",
        headers,
        body: JSON.stringify({
          messages: openAIMessageFormat.toApi(messages),
        }),
        signal,
      });
    },
    streamProtocol: openAIAdapter(),
  }), []);

  if (!user) {
    return (
      <main className="flex min-h-[70vh] items-center justify-center bg-[#fbf8f2] px-5 text-[#292624]">
        <section className="max-w-md rounded-2xl border border-[#e8dfd3] bg-white p-8 text-center shadow-sm">
          <h1 className="font-display text-2xl">Интерактивный помощник</h1>
          <p className="mt-3 text-sm text-neutral-600">
            Войдите в Conditera, чтобы открыть диалоговый интерфейс.
          </p>
          <Link href="/login" className="mt-6 inline-flex rounded-full bg-[#963b5d] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#7f2e4c]">
            Войти
          </Link>
        </section>
      </main>
    );
  }

  return (
    <main className="flex h-[100dvh] min-h-[560px] flex-col overflow-hidden bg-[#fbf8f2] text-[#292624]">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-[#e8dfd3] bg-[#fbf8f2] px-4 sm:px-6">
        <div className="min-w-0">
          <p className="font-display text-lg leading-tight">Уездный кондитер</p>
          <p className="text-[11px] text-neutral-500">Интерактивный помощник · OpenUI</p>
        </div>
        <Link href="/" className="shrink-0 rounded-full border border-[#e4d8cb] px-3 py-1.5 text-xs font-medium text-neutral-700 hover:bg-white">
          Вернуться в магазин
        </Link>
      </header>

      <section className="min-h-0 flex-1">
        <AgentInterface
          llm={llm}
          componentLibrary={openuiChatLibrary}
          agentName="Помощник Conditera"
          theme={{ mode: "light", lightTheme: conditeraOpenUITheme }}
          scrollVariant="always"
        />
      </section>
    </main>
  );
}
