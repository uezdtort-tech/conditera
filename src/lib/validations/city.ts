import { z } from "zod";
export const citySchema = z.object({
  id: z.string(), name: z.string(), slug: z.string(),
  region: z.string().nullable(), latitude: z.number().nullable(),
  longitude: z.number().nullable(), isMajor: z.boolean(),
});
export const citiesSearchParamsSchema = z.object({
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(30).optional().default(10),
});
export const reverseGeoBodySchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
