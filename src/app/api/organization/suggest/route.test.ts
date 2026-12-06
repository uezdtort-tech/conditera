import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(),
  getClientIP: vi.fn(() => "203.0.113.10"),
}));
vi.mock("@/lib/dadata", () => ({
  isDaDataConfigured: vi.fn(),
  suggestOrganizations: vi.fn(),
}));

import { rateLimit } from "@/lib/rate-limit";
import { isDaDataConfigured, suggestOrganizations } from "@/lib/dadata";
import { GET } from "./route";

describe("GET /api/organization/suggest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rateLimit).mockResolvedValue({ success: true, remaining: 10, resetAt: Date.now() + 60_000, retryAfterSec: 60 });
    vi.mocked(isDaDataConfigured).mockReturnValue(true);
    vi.mocked(suggestOrganizations).mockResolvedValue([{
      inn: "7707083893",
      ogrn: "1027700132195",
      kpp: "773601001",
      name: "ПАО Сбербанк",
      status: "ACTIVE",
      legalAddress: "Россия, Москва",
    }]);
  });

  it("supports registration-time lookup without a prior account session", async () => {
    const response = await GET(new NextRequest("http://localhost/api/organization/suggest?q=7707083893"));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.suggestions[0].inn).toBe("7707083893");
    expect(suggestOrganizations).toHaveBeenCalledWith("7707083893");
  });

  it("rejects overlong query strings", async () => {
    const query = "1".repeat(201);
    const response = await GET(new NextRequest(`http://localhost/api/organization/suggest?q=${query}`));
    expect(response.status).toBe(400);
    expect(suggestOrganizations).not.toHaveBeenCalled();
  });

  it("rate-limits requests by client IP", async () => {
    vi.mocked(rateLimit).mockResolvedValueOnce({ success: false, remaining: 0, resetAt: Date.now() + 60_000, retryAfterSec: 60 });
    const response = await GET(new NextRequest("http://localhost/api/organization/suggest?q=7707083893"));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
  });
});
