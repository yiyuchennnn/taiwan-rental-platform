import { Prisma, type PrismaClient } from "@prisma/client";
import type { PublicationEvidenceReader } from "./publication-evidence.js";
import { DraftError } from "./draft.service.js";
import { readGuardedPublicListing } from "./public-listing.service.js";
import {
  publicMapMaxCandidates, publicMapQuerySchema, publicMapResponseSchema, publicMapSourceSchema,
  type PublicMapData, type PublicMapMarker, type PublicMapSourceSelection,
} from "./public-map.schema.js";
import { publicListingMatches, publicProjectionConditions, readPublicSearchRegion } from "./public-search.filters.js";

type Candidate = { publicId: string; revision: number } & (
  { areaId: null; latitude: null; longitude: null; west: null; south: null; east: null; north: null } |
  { areaId: string; latitude: Prisma.Decimal; longitude: Prisma.Decimal; west: Prisma.Decimal; south: Prisma.Decimal; east: Prisma.Decimal; north: Prisma.Decimal }
);

function unavailable() {
  return new DraftError(503, "PUBLIC_MAP_UNAVAILABLE", "公開概略位置來源尚未就緒，請使用列表搜尋");
}

function mapDataUnavailable(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError &&
    (["P1001", "P1002", "P1017", "P2021", "P2024", "P2028"].includes(error.code) ||
      (error.code === "P2010" && ["42P01", "57014"].includes(String(error.meta?.code))));
}

export function createPublicMapService(db: PrismaClient, evidence?: PublicationEvidenceReader, selection?: PublicMapSourceSelection) {
  const parsedSource = publicMapSourceSchema.safeParse(selection);
  const source = parsedSource.success ? parsedSource.data : null;

  return async (input: unknown): Promise<PublicMapData> => {
    if (!source || !evidence) throw unavailable();
    const query = publicMapQuerySchema.parse(input);
    try {
      return await db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '2000ms'`;
        // Hold the selected release during this transaction so revocation and a
        // new read cannot concurrently use an already-revoked approval.
        const releases = await tx.$queryRaw<Array<{ authority: string }>>`
          SELECT "authority" FROM "PublicMapRelease"
          WHERE "authority" = ${source.authority} AND "revision" = ${source.revision}
            AND "approvedAt" <= CURRENT_TIMESTAMP AND "revokedAt" IS NULL
          FOR SHARE`;
        if (releases.length !== 1) throw unavailable();

        const region = await readPublicSearchRegion(tx, query);
        if (region?.publicationPolicy === "NOT_OPEN")
          return { source, region, status: "READY", markers: [], matchedListingCount: 0, containsUnmappedListings: false };

        const { west, south, east, north } = query.bbox;
        const predicates = publicProjectionConditions(query);
        // Unmapped active candidates are included only to establish that the
        // selected listing filters have incomplete map coverage. Their position
        // inside or outside the viewport is unknown.
        const candidates = await tx.$queryRaw<Candidate[]>(Prisma.sql`
          SELECT p."publicId", p.revision, k.id AS "areaId", k.latitude, k.longitude, k.west, k.south, k.east, k.north
          FROM "ListingPublication" p
          JOIN "Listing" l ON l.id = p."listingId"
          JOIN "User" u ON u.id = l."publisherId"
          JOIN "City" c ON c.code = p.snapshot->>'cityCode'
          LEFT JOIN "PublicMapAssignment" a ON a."publicId" = p."publicId" AND a."publicationRevision" = p.revision
            AND a.authority = ${source.authority} AND a."sourceRevision" = ${source.revision}
          LEFT JOIN "PublicMapArea" k ON k.id = a."areaId"
            AND k.authority = a.authority AND k."sourceRevision" = a."sourceRevision"
          WHERE ${Prisma.join(predicates, " AND ")}
            AND (k.id IS NULL OR (k.longitude BETWEEN ${west} AND ${east} AND k.latitude BETWEEN ${south} AND ${north}))
          ORDER BY p."publicId" COLLATE "C"
          LIMIT ${publicMapMaxCandidates + 1}`);

        const markers = new Map<string, PublicMapMarker>();
        let matchedListingCount = 0;
        let containsUnmappedListings = false;
        for (const candidate of candidates) {
          let saved;
          try { saved = await readGuardedPublicListing(tx, candidate.publicId, evidence); }
          catch (error) {
            if (error instanceof DraftError && error.status === 404) continue;
            throw error;
          }
          const listing = saved.snapshot;
          if (!publicListingMatches(listing, query)) continue;

          // Publication or privacy changed during the read, so no longer use
          // the previous public representative point.
          if (!candidate.areaId || saved.revision !== candidate.revision) {
            containsUnmappedListings = true;
            continue;
          }
          let marker = markers.get(candidate.areaId);
          if (!marker) {
            marker = {
              areaId: candidate.areaId,
              position: {
                kind: "APPROXIMATE_AREA",
                latitude: candidate.latitude.toNumber(),
                longitude: candidate.longitude.toNumber(),
                bounds: { west: candidate.west.toNumber(), south: candidate.south.toNumber(),
                  east: candidate.east.toNumber(), north: candidate.north.toNumber() },
              },
              listingCount: 0,
              listings: [],
            };
            markers.set(candidate.areaId, marker);
          }
          marker.listings.push({
            publicId: listing.publicId, revision: listing.revision, title: listing.title,
            cityCode: listing.cityCode, districtCode: listing.districtCode, rent: listing.rent,
            fixedMonthlyTotal: listing.feeSummary?.fixedMonthlyTotal ?? null,
            fixedMonthlyApproximate: listing.feeSummary?.approximate ?? null,
            usageCharges: listing.feeSummary?.usageCharges ?? null,
          });
          marker.listingCount++;
          matchedListingCount++;
        }
        if (candidates.length > publicMapMaxCandidates)
          return { source, region, status: "NARROW_SEARCH", markers: [], matchedListingCount: null, containsUnmappedListings: null };

        const result = publicMapResponseSchema.safeParse({ data: {
          source, region, status: "READY", markers: Array.from(markers.values()), matchedListingCount, containsUnmappedListings,
        } });
        if (!result.success)
          throw new DraftError(503, "PUBLIC_PROJECTION_INVALID", "公開資料需重新核對");
        return result.data.data;
      }, { maxWait: 5000, timeout: 10000 });
    } catch (error) {
      if (mapDataUnavailable(error)) throw unavailable();
      throw error;
    }
  };
}
