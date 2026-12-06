import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));

import { sendNotification } from "./notifications";

describe("sendNotification durable persistence contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    const profileBuilder = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          id: "11111111-1111-4111-8111-111111111106",
          email: "buyer@example.test",
          phone: null,
          name: "Покупатель",
          notify_prefs: null,
        },
        error: null,
      }),
    };

    const notificationBuilder = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      gte: vi.fn().mockResolvedValue({ count: 0, error: null }),
      insert: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: null,
        error: { code: "XX000", message: "database unavailable" },
      }),
    };

    mocks.from.mockImplementation((table: string) => {
      if (table === "profiles") return profileBuilder;
      if (table === "notifications") return notificationBuilder;
      throw new Error(`Unexpected table: ${table}`);
    });
  });

  it("propagates notification insert failures so the domain-event worker retries", async () => {
    await expect(
      sendNotification({
        userId: "11111111-1111-4111-8111-111111111106",
        template: "ORDER_CONFIRMED",
        failOnPersistenceError: true,
        vars: { orderNumber: "ORD-TEST-1", confectionerName: "Кондитер" },
      })
    ).rejects.toThrow("Не удалось поставить уведомление в очередь: database unavailable");
  });

  it("keeps best-effort callers non-blocking unless they opt into retry semantics", async () => {
    await expect(
      sendNotification({
        userId: "11111111-1111-4111-8111-111111111106",
        template: "ORDER_CONFIRMED",
        vars: { orderNumber: "ORD-TEST-2", confectionerName: "Кондитер" },
      })
    ).resolves.toEqual({ notificationIds: [] });
  });
});
