import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({ getUserFromRequest: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn() }));
vi.mock("@/lib/dadata", () => ({
  isDaDataConfigured: vi.fn(),
  suggestAddresses: vi.fn(),
}));

import { getUserFromRequest } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { isDaDataConfigured, suggestAddresses } from "@/lib/dadata";
import { GET } from "./route";

describe("GET /api/address/suggest", () => {
  beforeEach(() => {
    vi.mocked(getUserFromRequest).mockResolvedValue({ userId: "buyer-1" } as never);
    vi.mocked(rateLimit).mockResolvedValue({ success: true, remaining: 10, resetAt: Date.now() + 60_000, retryAfterSec: 60 });
    vi.mocked(isDaDataConfigured).mockReturnValue(true);
    vi.mocked(suggestAddresses).mockResolvedValue([{
      value: "Россия, г Москва, ул Тверская, д 1",
      unrestricted_value: "Россия, г Москва, ул Тверская, д 1",
      data: { city: "Москва", street: "Тверская", house: "1", fias_id: "fias-1" },
    }]);
  });

  it("requires authentication", async () => {
    vi.mocked(getUserFromRequest).mockResolvedValueOnce(null as never);
    const response = await GET(new NextRequest("http://localhost/api/address/suggest?q=Москва"));
    expect(response.status).toBe(401);
  });

  it("validates query length before calling DaData", async () => {
    const response = await GET(new NextRequest("http://localhost/api/address/suggest?q=м"));
    expect(response.status).toBe(200);
    expect(suggestAddresses).not.toHaveBeenCalled();
  });

  it("rate-limits authenticated users", async () => {
    vi.mocked(rateLimit).mockResolvedValueOnce({ success: false, remaining: 0, resetAt: Date.now() + 60_000, retryAfterSec: 60 });
    const response = await GET(new NextRequest("http://localhost/api/address/suggest?q=Москва"));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
  });

  it("returns structured address suggestions", async () => {
    const response = await GET(new NextRequest("http://localhost/api/address/suggest?q=Москва"));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.suggestions[0].data.fias_id).toBe("fias-1");
    expect(suggestAddresses).toHaveBeenCalledWith("Москва", 7);
  });
});
