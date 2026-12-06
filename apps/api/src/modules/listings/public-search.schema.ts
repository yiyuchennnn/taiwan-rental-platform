import { z } from "zod";
import { publicListingSchema } from "./public-listing.schema.js";
import { buildingTypes, rentalTypes, textField } from "./input-rules.js";

const code = z.string().regex(/^[A-Za-z0-9_-]{1,30}$/);
const integer = (max: number) => z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(max));
const selections = <T extends readonly [string, ...string[]]>(values: T) =>
  z.union([z.enum(values), z.array(z.enum(values)).min(1).max(values.length)])
    .transform(value => [...new Set(Array.isArray(value) ? value : [value])].sort())
    .default([]);

/** Only fields already present in the trusted public projection. */
export const publicSearchFilterFields = {
  cityCode: code.optional(),
  districtCode: code.optional(),
  q: textField(80).optional(),
  rentMin: integer(10_000_000).optional(),
  rentMax: integer(10_000_000).optional(),
  rentalType: selections(rentalTypes),
  buildingType: selections(buildingTypes),
};
const publicSearchFilterValues = z.object(publicSearchFilterFields);
export type PublicSearchFilters = z.infer<typeof publicSearchFilterValues>;
export function validatePublicSearchFilters(value: PublicSearchFilters, ctx: z.RefinementCtx) {
  if (value.districtCode && !value.cityCode)
    ctx.addIssue({ code: "custom", path: ["districtCode"], message: "請先選擇縣市" });
  if (value.rentMin !== undefined && value.rentMax !== undefined && value.rentMin > value.rentMax)
    ctx.addIssue({ code: "custom", path: ["rentMax"], message: "最高月租需大於或等於最低月租" });
}
export const publicSearchQuerySchema = z.object({
  ...publicSearchFilterFields,
  sort: z.enum(["NEWEST", "RENT_ASC", "RENT_DESC"]).default("NEWEST"),
  limit: integer(100).default(20),
  cursor: z.string().min(1).max(2048).optional(),
}).strict().superRefine(validatePublicSearchFilters);
export type PublicSearchQuery = z.infer<typeof publicSearchQuerySchema>;

export const publicSearchResponseSchema = z.object({
  data: z.object({
    items: z.array(publicListingSchema).max(100),
    nextCursor: z.string().nullable(),
    page: z.object({
      limit: z.number().int().min(1).max(100),
      returnedCount: z.number().int().min(0).max(100),
      continuationReason: z.enum(["MORE_RESULTS", "SCAN_LIMIT"]).nullable(),
    }).strict(),
    region: z.object({
      cityCode: z.string(),
      publicationPolicy: z.enum(["OPEN", "STOP_NEW", "NOT_OPEN"]),
    }).strict().nullable(),
  }).strict(),
}).strict();
