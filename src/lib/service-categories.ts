import type { ServiceCategory } from "@/lib/types";

/** Категории, которые оформляются как бронирование услуги, а не как товарная корзина. */
export const BOOKABLE_SERVICE_CATEGORIES: ReadonlySet<ServiceCategory> = new Set([
  "animator_clown",
  "animator_hero",
  "animator_show",
  "animator_facepaint",
  "animator_quest",
  "game_zone",
  "photographer",
  "videographer",
  "music",
  "host",
  "masterclass",
  "trampoline",
  "kids_room",
]);

export function isBookableServiceCategory(category: string): boolean {
  return BOOKABLE_SERVICE_CATEGORIES.has(category as ServiceCategory);
}
