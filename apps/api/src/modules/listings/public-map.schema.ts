import { z } from "zod";
import { publicSearchFilterFields, validatePublicSearchFilters } from "./public-search.schema.js";

export const publicMapMaxCandidates = 200;
const validSourcePart = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/);

/** Public attribution and approved dataset version, never internal evidence, URLs or credentials. */
export const publicMapSourceSchema = z.object({ authority: validSourcePart, revision: validSourcePart }).strict();
export type PublicMapSourceSelection = z.infer<typeof publicMapSourceSchema>;

const longitude = z.number().finite().min(-180).max(180);
const latitude = z.number().finite().min(-90).max(90);
const boundsSchema = z.object({ west: longitude, south: latitude, east: longitude, north: latitude }).strict();

const coordinateText = "-?(?:0|[1-9][0-9]{0,2})(?:\\.[0-9]+)?";
const bboxPattern = new RegExp(`^${coordinateText},${coordinateText},${coordinateText},${coordinateText}$`);
export const publicMapQuerySchema = z.object({
  ...publicSearchFilterFields,
  bbox: z.string().max(160).regex(bboxPattern).transform(value => {
    const [west, south, east, north] = value.split(",").map(Number);
    return { west, south, east, north };
  }).pipe(boundsSchema).refine(box => box.west < box.east && box.south < box.north, "請使用有效且未跨換日線的地圖範圍"),
}).strict().superRefine(validatePublicSearchFilters);

const marker = z.object({
  areaId: z.uuid(),
  position: z.object({
    kind: z.literal("APPROXIMATE_AREA"),
    latitude,
    longitude,
    bounds: boundsSchema,
  }).strict(),
  listingCount: z.number().int().min(1).max(publicMapMaxCandidates),
  listings: z.array(z.object({
    publicId: z.uuid(),
    revision: z.number().int().positive(),
    title: z.string(),
    cityCode: z.string(),
    districtCode: z.string(),
    rent: z.number().int().min(1).max(10_000_000),
    fixedMonthlyTotal: z.number().int().nullable(),
    fixedMonthlyApproximate: z.boolean().nullable(),
    usageCharges: z.array(z.string()).nullable(),
  }).strict()).min(1).max(publicMapMaxCandidates),
}).strict();

const common = {
  source: publicMapSourceSchema,
  region: z.object({
    cityCode: z.string(),
    publicationPolicy: z.enum(["OPEN", "STOP_NEW", "NOT_OPEN"]),
  }).strict().nullable(),
};
export const publicMapResponseSchema = z.object({
  data: z.discriminatedUnion("status", [
    z.object({
      ...common,
      status: z.literal("READY"),
      markers: z.array(marker).max(publicMapMaxCandidates),
      matchedListingCount: z.number().int().min(0).max(publicMapMaxCandidates),
      containsUnmappedListings: z.boolean(),
    }).strict(),
    z.object({
      ...common,
      status: z.literal("NARROW_SEARCH"),
      markers: z.tuple([]),
      matchedListingCount: z.null(),
      containsUnmappedListings: z.null(),
    }).strict(),
  ]),
}).strict();
type PublicMapResponse = z.infer<typeof publicMapResponseSchema>;
export type PublicMapData = PublicMapResponse["data"];
export type PublicMapMarker = z.infer<typeof marker>;
