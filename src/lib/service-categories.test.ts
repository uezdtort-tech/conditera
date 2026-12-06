import { describe, expect, it } from "vitest";
import { SERVICE_CATEGORIES } from "@/lib/mock-data-services";
import { isBookableServiceCategory } from "@/lib/service-categories";

describe("service booking categories", () => {
  it("publishes game zones as a distinct marketplace category", () => {
    expect(SERVICE_CATEGORIES.some((category) => category.slug === "game_zone")).toBe(true);
    expect(isBookableServiceCategory("game_zone")).toBe(true);
  });

  it("routes animation, venues and activity services through booking", () => {
    for (const category of [
      "animator_quest",
      "animator_show",
      "game_zone",
      "masterclass",
      "trampoline",
      "kids_room",
    ]) {
      expect(isBookableServiceCategory(category)).toBe(true);
    }
  });

  it("does not turn printed goods into time-slot bookings", () => {
    expect(isBookableServiceCategory("print_gingerbread")).toBe(false);
  });
});
