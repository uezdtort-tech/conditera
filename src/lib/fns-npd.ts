/**
 * Публичная проверка статуса плательщика НПД через официальный API ФНС.
 * API бесплатный, без ключа. Ограничение ФНС: не более 2 запросов/минуту с IP.
 */
import { validateInnChecksum } from "@/lib/dadata";

const FNS_NPD_STATUS_URL = "https://statusnpd.nalog.ru/api/v1/tracker/taxpayer_status";

export type NpdStatusResult = {
  success: true;
  inn: string;
  requestDate: string;
  status: boolean;
  message: string;
  checkedAt: string;
};

export class FnsNpdError extends Error {
  constructor(message: string, public readonly kind: "invalid" | "unavailable" | "protocol") {
    super(message);
    this.name = "FnsNpdError";
  }
}

export function isValidNpdInn(inn: string): boolean {
  return /^\\d{12}$/.test(inn) && validateInnChecksum(inn);
}

export async function checkNpdStatus(inn: string, requestDate = new Date().toISOString().slice(0, 10)): Promise<NpdStatusResult> {
  const normalizedInn = inn.replace(/\\s+/g, "");
  if (!isValidNpdInn(normalizedInn)) {
    throw new FnsNpdError("Для проверки НПД нужен корректный 12-значный ИНН физического лица или ИП.", "invalid");
  }
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(requestDate) || Number.isNaN(Date.parse(requestDate))) {
    throw new FnsNpdError("Некорректная дата проверки.", "invalid");
  }

  let response: Response;
  try {
    response = await fetch(FNS_NPD_STATUS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ inn: normalizedInn, requestDate }),
      cache: "no-store",
      signal: AbortSignal.timeout(65_000),
    });
  } catch (error) {
    throw new FnsNpdError(
      error instanceof Error && error.name === "TimeoutError"
        ? "ФНС не ответила за отведённое время. Повторите проверку позже."
        : "Сервис ФНС временно недоступен. Повторите проверку позже.",
      "unavailable",
    );
  }

  if (!response.ok) {
    throw new FnsNpdError(`Сервис ФНС вернул HTTP ${response.status}. Повторите проверку позже.`, "unavailable");
  }

  let payload: { status?: unknown; message?: unknown };
  try {
    payload = await response.json() as { status?: unknown; message?: unknown };
  } catch {
    throw new FnsNpdError("ФНС вернула ответ в неизвестном формате.", "protocol");
  }

  if (typeof payload.status !== "boolean") {
    throw new FnsNpdError("ФНС не подтвердила статус. Это не считается успешной проверкой.", "protocol");
  }

  return {
    success: true,
    inn: normalizedInn,
    requestDate,
    status: payload.status,
    message: typeof payload.message === "string" ? payload.message : (payload.status ? "Статус НПД подтверждён ФНС." : "ФНС не подтвердила статус НПД на указанную дату."),
    checkedAt: new Date().toISOString(),
  };
}
