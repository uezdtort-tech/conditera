import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./supabase/admin", () => ({ supabaseAdmin: {} }));

import { isDaDataConfigured, suggestAddresses, suggestOrganizations, validateInnChecksum, verifyOrganization } from "./dadata";

describe("DaData integration", () => {
  beforeEach(() => {
    vi.stubEnv("DADATA_API_KEY", "test-dadata-token");
    vi.stubEnv("DADATA_SECRET_KEY", "test-secret-must-not-be-sent-to-suggestions");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("recognizes valid 10- and 12-digit INN checksums and rejects malformed values", () => {
    expect(validateInnChecksum("7707083893")).toBe(true);
    expect(validateInnChecksum("500100732259")).toBe(true);
    expect(validateInnChecksum("7707083890")).toBe(false);
    expect(validateInnChecksum("123")).toBe(false);
  });

  it("requests Russian address suggestions with API token only and returns structured address data", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      suggestions: [{
        value: "Россия, г Москва, ул Тверская, д 1",
        unrestricted_value: "Россия, г Москва, ул Тверская, д 1",
        data: { postal_code: "125009", city: "Москва", street: "Тверская", house: "1", fias_id: "fias-1", geo_lat: "55.75", geo_lon: "37.61" },
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const suggestions = await suggestAddresses("Москва, Тверская 1", 7);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].data.fias_id).toBe("fias-1");
    const [url, options] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/suggest/address");
    expect(options.headers.Authorization).toBe("Token test-dadata-token");
    expect(options.headers["X-Secret"]).toBeUndefined();
    expect(JSON.parse(options.body).count).toBe(7);
  });

  it("returns multiple organization matches for the registration autocomplete", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      suggestions: [
        { data: { inn: "7707083893", ogrn: "1027700132195", name: { short: "ПАО Сбербанк" }, state: { status: "ACTIVE" }, opf: {} } },
        { data: { inn: "500100732259", ogrn: "304500116000157", name: { short: "ИП Иванов" }, state: { status: "ACTIVE" }, opf: {} } },
      ],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const suggestions = await suggestOrganizations("Сбербанк");
    expect(suggestions).toHaveLength(2);
    expect(suggestions.map((item) => item.inn)).toEqual(["7707083893", "500100732259"]);
    const [, options] = fetchMock.mock.calls[0];
    expect(options.headers.Authorization).toBe("Token test-dadata-token");
    expect(options.headers["X-Secret"]).toBeUndefined();
  });

  it("uses findById to verify an INN and maps registry status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      suggestions: [{
        data: {
          inn: "7707083893",
          ogrn: "1027700132195",
          kpp: "773601001",
          name: { short: "ПАО Сбербанк", full: "Публичное акционерное общество Сбербанк" },
          opf: { type: "LEGAL", code: "12247", short: "ПАО" },
          state: { status: "ACTIVE", registration_date: 1000000000000 },
          address: { value: "Москва", unrestricted_value: "Россия, Москва" },
          management: { name: "Иванов Иван", post: "Президент" },
        },
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await verifyOrganization("7707083893");
    expect(result.success).toBe(true);
    expect(result.isAllowed).toBe(true);
    expect(result.status).toBe("ACTIVE");
    expect(result.normalized?.inn).toBe("7707083893");
    expect(String(fetchMock.mock.calls[0][0])).toContain("/findById/party");
  });

  it("does not mark an unconfigured provider as a successful verification", async () => {
    vi.stubEnv("DADATA_API_KEY", "");
    const result = await verifyOrganization("7707083893");
    expect(result.success).toBe(false);
    expect(result.status).toBe("UNKNOWN");
    expect(result.isAllowed).toBe(false);
    expect(result.reason).toContain("ручная проверка");
  });

  it("explains that a personal INN lookup does not certify NPD status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ suggestions: [] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    })));
    const result = await verifyOrganization("500100732259");
    expect(result.status).toBe("UNKNOWN");
    expect(result.isAllowed).toBe(false);
    expect(result.reason).toContain("не подтверждает статус плательщика НПД");
  });

  it("reports configuration from the server-side token only", () => {
    expect(isDaDataConfigured()).toBe(true);
  });
});
