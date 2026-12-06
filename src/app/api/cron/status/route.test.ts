import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => {
  const state = {
    user: null as null | { id: string; roles: string[] },
    rows: [] as Array<Record<string, unknown>>,
    selectError: null as null | { message: string },
    insertError: null as null | { message: string },
    inserted: null as null | Record<string, unknown>,
  };
  const from = vi.fn((_table: string) => {
    const query: any = {
      select: vi.fn(() => query),
      order: vi.fn(() => query),
      limit: vi.fn(async () => ({ data: state.selectError ? null : state.rows, error: state.selectError })),
      insert: vi.fn((payload: Record<string, unknown>) => {
        state.inserted = payload;
        return query;
      }),
      single: vi.fn(async () => ({
        data: state.insertError ? null : {
          id: "run-1",
          created_at: "2026-12-06T12:00:00.000Z",
          duration: null,
          sent: null,
          notified: null,
          total_points: null,
          error_message: null,
          ...state.inserted,
        },
        error: state.insertError,
      })),
    };
    return query;
  });
  return { state, from };
});

vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: mocks.from } }));
vi.mock("@/lib/auth", () => ({ getUserFromRequest: vi.fn(async () => mocks.state.user) }));

import { GET, POST } from "./route";

function request(method: "GET" | "POST", body?: unknown, cronSecret?: string) {
  return new NextRequest("https://conditera.test/api/cron/status", {
    method,
    headers: {
      ...(cronSecret ? { "X-Cron-Secret": cronSecret } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("cron status endpoint authorization and durable run logging", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", "cron-test-secret");
    mocks.state.user = null;
    mocks.state.rows = [];
    mocks.state.selectError = null;
    mocks.state.insertError = null;
    mocks.state.inserted = null;
    mocks.from.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("rejects anonymous GET", async () => {
    expect((await GET(request("GET"))).status).toBe(401);
  });
  it("rejects a non-admin authenticated GET", async () => {
    mocks.state.user = { id: "customer-1", roles: ["CUSTOMER"] };
    expect((await GET(request("GET"))).status).toBe(403);
  });
  it("allows an active admin session to read cron history", async () => {
    mocks.state.user = { id: "admin-1", roles: ["ADMIN"] };
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ runs: [], total: 0 });
  });
  it("allows the machine cron secret to read cron history", async () => {
    expect((await GET(request("GET", undefined, "cron-test-secret"))).status).toBe(200);
  });
  it("does not silently convert an invalid status into success", async () => {
    const response = await POST(request("POST", { workflow: "backup", status: "garbage" }, "cron-test-secret"));
    expect(response.status).toBe(400);
    expect(mocks.state.inserted).toBeNull();
  });
  it("rejects a negative duration", async () => {
    const response = await POST(request("POST", { workflow: "backup", status: "success", duration: -1 }, "cron-test-secret"));
    expect(response.status).toBe(400);
    expect(mocks.state.inserted).toBeNull();
  });
  it("rejects fractional delivery counters", async () => {
    const response = await POST(request("POST", { workflow: "digest", status: "success", sent: 1.5 }, "cron-test-secret"));
    expect(response.status).toBe(400);
    expect(mocks.state.inserted).toBeNull();
  });
  it("appends an independent run record", async () => {
    const response = await POST(request("POST", { workflow: "backup", status: "success", duration: 10, sent: 2 }, "cron-test-secret"));
    expect(response.status).toBe(201);
    expect(mocks.from).toHaveBeenCalledWith("cron_run_logs");
    expect(mocks.state.inserted).toMatchObject({ workflow: "backup", status: "success", duration: 10, sent: 2 });
    expect(await response.json()).toMatchObject({
      success: true,
      run: { id: "run-1", workflow: "backup", status: "success", duration: 10, sent: 2 },
    });
  });
  it("fails closed when the cron history database is unavailable", async () => {
    mocks.state.selectError = { message: "database unavailable" };
    expect((await GET(request("GET", undefined, "cron-test-secret"))).status).toBe(500);
  });
  it("fails closed when a run cannot be persisted", async () => {
    mocks.state.insertError = { message: "database unavailable" };
    expect((await POST(request("POST", { workflow: "backup", status: "success" }, "cron-test-secret"))).status).toBe(500);
  });
});
