import { Prisma } from "@prisma/client";
import type { z } from "zod";
import { DraftError } from "./draft.service.js";
import type { publicListingSchema } from "./public-listing.schema.js";
import type { PublicSearchFilters } from "./public-search.schema.js";

type PublicListing = z.infer<typeof publicListingSchema>;
export const publicRent = Prisma.sql`CASE WHEN jsonb_typeof(p.snapshot->'rent') = 'number' THEN (p.snapshot->>'rent')::numeric ELSE NULL END`;

export function publicListingMatches(row: PublicListing, query: PublicSearchFilters) {
  return (!query.cityCode || row.cityCode === query.cityCode) &&
    (!query.districtCode || row.districtCode === query.districtCode) &&
    (query.rentMin === undefined || row.rent >= query.rentMin) &&
    (query.rentMax === undefined || row.rent <= query.rentMax) &&
    (!query.rentalType.length || query.rentalType.some(value => value === row.rentalType)) &&
    (!query.buildingType.length || query.buildingType.some(value => value === row.buildingType)) &&
    (!query.q || `${row.title}\n${row.description}`.toLowerCase().includes(query.q.toLowerCase()));
}

export function publicProjectionConditions(query: PublicSearchFilters) {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`l.status = 'PUBLISHED' AND l."moderationStatus" = 'NONE' AND u."isActive" = true AND l.revision = p.revision AND l."publicId" = p."publicId"`,
    Prisma.sql`c."publicationPolicy" IN ('OPEN', 'STOP_NEW')`,
  ];
  if (query.cityCode) conditions.push(Prisma.sql`p.snapshot->>'cityCode' = ${query.cityCode}`);
  if (query.districtCode) conditions.push(Prisma.sql`p.snapshot->>'districtCode' = ${query.districtCode}`);
  if (query.q) conditions.push(Prisma.sql`strpos(lower(coalesce(p.snapshot->>'title', '') || E'\n' || coalesce(p.snapshot->>'description', '')), lower(${query.q})) > 0`);
  if (query.rentMin !== undefined) conditions.push(Prisma.sql`${publicRent} >= ${query.rentMin}`);
  if (query.rentMax !== undefined) conditions.push(Prisma.sql`${publicRent} <= ${query.rentMax}`);
  if (query.rentalType.length) conditions.push(Prisma.sql`p.snapshot->>'rentalType' IN (${Prisma.join(query.rentalType)})`);
  if (query.buildingType.length) conditions.push(Prisma.sql`p.snapshot->>'buildingType' IN (${Prisma.join(query.buildingType)})`);
  return conditions;
}

export async function readPublicSearchRegion(tx: Prisma.TransactionClient, query: PublicSearchFilters): Promise<{
  cityCode: string; publicationPolicy: "OPEN" | "STOP_NEW" | "NOT_OPEN";
} | null> {
  if (!query.cityCode) return null;
  const city = await tx.city.findUnique({ where: { code: query.cityCode }, select: { publicationPolicy: true } });
  if (!city) throw new DraftError(400, "INVALID_SEARCH_REGION", "請選擇有效縣市");
  const { publicationPolicy } = city;
  if (publicationPolicy !== "OPEN" && publicationPolicy !== "STOP_NEW" && publicationPolicy !== "NOT_OPEN")
    throw new DraftError(503, "REGION_POLICY_UNAVAILABLE", "地區狀態需重新核對");
  if (query.districtCode && !await tx.district.findUnique({
    where: { cityCode_code: { cityCode: query.cityCode, code: query.districtCode } }, select: { code: true },
  })) throw new DraftError(400, "INVALID_SEARCH_REGION", "請選擇有效行政區");
  return { cityCode: query.cityCode, publicationPolicy };
}
