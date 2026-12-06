import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: {} }));
import { ORDER_TRANSITIONS, isTransitionAllowed } from "./lifecycle";
import { TEMPLATES } from "@/lib/notifications";

describe("order business-event notifications", () => {
  it("keeps payment as a hard gate before confectioner acceptance", () => {
    const accept = isTransitionAllowed("PENDING", "CONFIRMED");
    expect(accept?.condition).toBe("payment_confirmed_or_cash");
    expect(accept?.notify).toContain("customer");
  });

  it("requires an assigned confectioner to start production after confirmation", () => {
    const start = isTransitionAllowed("CONFIRMED", "PREPARING");
    expect(start?.condition).toBe("assignment_required");
    expect(start?.roles).toContain("CONFECTIONER");
    expect(start?.notify).toEqual(expect.arrayContaining(["customer", "confectioner"]));
    expect(start?.notification).toBe("ORDER_IN_PRODUCTION");
  });

  it("notifies both parties when production starts and when the order is ready", () => {
    for (const [from, to] of [["CONFIRMED", "PREPARING"], ["PREPARING", "READY"]]) {
      const transition = isTransitionAllowed(from, to);
      expect(transition?.notify).toEqual(expect.arrayContaining(["customer", "confectioner"]));
      expect(transition?.notification).toBeTruthy();
    }
  });

  it("provides an actionable low-stock notification template", () => {
    const template = TEMPLATES.INVENTORY_LOW_STOCK;
    expect(template.category).toBe("orderUpdates");
    expect(template.title({ itemName: "Сахар" })).toContain("Сахар");
    expect(template.body({ itemName: "Сахар", quantity: 1, minQuantity: 3, unit: "кг" })).toContain("1 кг");
  });
});
