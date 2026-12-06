import { z } from "zod";

export const paginationParamsSchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(10),
});

export const citySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  region: z.string().nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  isMajor: z.boolean(),
});

export const citiesSearchParamsSchema = paginationParamsSchema.extend({
  q: z.string().trim().min(1, "Query is required").max(100),
});

export const majorCitiesParamsSchema = paginationParamsSchema;

export const reverseGeoBodySchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
