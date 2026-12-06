import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { publicListingSchema } from "./public-listing.schema.js";
import { DraftError } from "./draft.service.js";
import type { PublicationEvidenceReader } from "./publication-evidence.js";
import { readGuardedPublicListing } from "./public-listing.service.js";
import { publicSearchQuerySchema, type PublicSearchQuery } from "./public-search.schema.js";
import { publicListingMatches, publicProjectionConditions, publicRent, readPublicSearchRegion } from "./public-search.filters.js";

// Development fallback only. Multi-instance runtime must inject one server-owned secret.
const processCursorSecret = randomBytes(32);
const scanLimit = 200;
type PublicListing = z.infer<typeof publicListingSchema>;
const cursorSchema = z.object({
  v: z.literal(1), query: z.string().length(64), publicId: z.uuid(),
  revision: z.number().int().positive(), rent: z.number().int().positive(),
  publicationHistory: z.enum(["KNOWN", "UNKNOWN"]), firstPublishedAt: z.string().nullable(),
}).strict();
type Cursor = z.infer<typeof cursorSchema>;
const invalidCursor = (): never => { throw new DraftError(400, "INVALID_SEARCH_CURSOR", "搜尋條件或游標已變更，請重新搜尋"); };
const staleCursor = (): never => { throw new DraftError(409, "PUBLIC_SEARCH_CHANGED", "房源內容已變更，請重新搜尋"); };
const digest = (query: PublicSearchQuery) => {
  const { cursor: _cursor, ...filters } = query;
  return createHash("sha256").update(JSON.stringify(filters)).digest("hex");
};
function validSortSource(row: PublicListing) {
  const validTime = row.publicationHistory === "UNKNOWN"
    ? row.firstPublishedAt === null
    : row.firstPublishedAt !== null && Number.isFinite(Date.parse(row.firstPublishedAt)) &&
      new Date(row.firstPublishedAt).toISOString() === row.firstPublishedAt;
  if (!validTime || row.rent < 1 || row.rent > 10_000_000)
    throw new DraftError(503, "PUBLIC_PROJECTION_INVALID", "公開資料需重新核對");
}
/** Bounded public-projection slice. No private address, equipment or coordinates are queried. */
export function createPublicSearchService(
  db: PrismaClient,
  evidence?: PublicationEvidenceReader,
  cursorSecret: Buffer = processCursorSecret,
) {
  if (cursorSecret.length < 32) throw new Error("Public search cursor secret must contain at least 32 bytes");
  const key = Buffer.from(cursorSecret);
  const sign = (body: string) => createHmac("sha256", key).update(body).digest("base64url");
  function encode(row: PublicListing, query: PublicSearchQuery) {
    const payload: Cursor = { v: 1, query: digest(query), publicId: row.publicId, revision: row.revision,
      rent: row.rent, publicationHistory: row.publicationHistory, firstPublishedAt: row.firstPublishedAt };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${sign(body)}`;
  }
  function decode(value: string, query: PublicSearchQuery): Cursor {
    const parts = value.split(".");
    const [body, signature] = parts;
    if (parts.length !== 2 || !body || !signature || !/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return invalidCursor();
    const expected = sign(body);
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return invalidCursor();
    try {
      const parsed = cursorSchema.parse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
      if (parsed.query !== digest(query)) return invalidCursor();
      return parsed;
    } catch { return invalidCursor(); }
  }

  return {
    async search(input: unknown) {
      const query = publicSearchQuerySchema.parse(input);
      const cursor = query.cursor ? decode(query.cursor, query) : null;
      return db.$transaction(async tx => {
        // Initial technical budget, not a measured SLA; prevents unbounded DB sorting work.
        await tx.$executeRaw`SET LOCAL statement_timeout = '2000ms'`;
        const region = await readPublicSearchRegion(tx, query);
        const response = (items: PublicListing[], nextCursor: string | null, continuationReason: "MORE_RESULTS" | "SCAN_LIMIT" | null) => ({
          items, nextCursor, page: { limit: query.limit, returnedCount: items.length, continuationReason }, region,
        });
        if (region?.publicationPolicy === "NOT_OPEN") return response([], null, null);
        if (cursor) {
          let current;
          try { current = await readGuardedPublicListing(tx, cursor.publicId, evidence); }
          catch (error) { if (error instanceof DraftError && error.status === 404) return staleCursor(); throw error; }
          validSortSource(current.snapshot);
          if (current.revision !== cursor.revision || current.snapshot.rent !== cursor.rent ||
            current.snapshot.firstPublishedAt !== cursor.firstPublishedAt ||
            current.snapshot.publicationHistory !== cursor.publicationHistory || !publicListingMatches(current.snapshot, query)) return staleCursor();
        }
        const rent = publicRent;
        const known = Prisma.sql`CASE WHEN p.snapshot->>'publicationHistory' = 'KNOWN' AND p.snapshot->>'firstPublishedAt' IS NOT NULL THEN 0 ELSE 1 END`;
        const first = Prisma.sql`(p.snapshot->>'firstPublishedAt') COLLATE "C"`;
        const id = Prisma.sql`p."publicId" COLLATE "C"`;
        const conditions = publicProjectionConditions(query);
        if (cursor) {
          const afterFirst = cursor.publicationHistory === "KNOWN"
            ? Prisma.sql`(${known} = 1 OR (${known} = 0 AND (${first} < ${cursor.firstPublishedAt} OR (${first} = ${cursor.firstPublishedAt} AND ${id} > ${cursor.publicId}))))`
            : Prisma.sql`(${known} = 1 AND ${id} > ${cursor.publicId})`;
          conditions.push(query.sort === "NEWEST" ? afterFirst : Prisma.sql`(
            ${rent} ${query.sort === "RENT_ASC" ? Prisma.sql`>` : Prisma.sql`<`} ${cursor.rent}
            OR (${rent} = ${cursor.rent} AND ${afterFirst}))`);
        }
        const order = query.sort === "NEWEST" ? Prisma.empty : Prisma.sql`${rent} ${query.sort === "RENT_ASC" ? Prisma.sql`ASC` : Prisma.sql`DESC`} NULLS LAST,`;
        const candidates = await tx.$queryRaw<Array<{ publicId: string }>>(Prisma.sql`
          SELECT p."publicId" FROM "ListingPublication" p
          JOIN "Listing" l ON l.id = p."listingId"
          JOIN "User" u ON u.id = l."publisherId"
          JOIN "City" c ON c.code = p.snapshot->>'cityCode'
          WHERE ${Prisma.join(conditions, " AND ")}
          ORDER BY ${order} ${known} ASC, CASE WHEN ${known} = 0 THEN ${first} ELSE NULL END DESC NULLS LAST, ${id} ASC
          LIMIT ${scanLimit + 1}`);
        const visible: PublicListing[] = [];
        for (const candidate of candidates.slice(0, scanLimit)) {
          try {
            const current = await readGuardedPublicListing(tx, candidate.publicId, evidence);
            validSortSource(current.snapshot);
            if (publicListingMatches(current.snapshot, query)) visible.push(current.snapshot);
          } catch (error) {
            // Concurrent withdrawal is omitted; unknown proof/projection blocks the response.
            if (!(error instanceof DraftError && error.status === 404)) throw error;
          }
          if (visible.length > query.limit) break;
        }
        const items = visible.slice(0, query.limit);
        if (visible.length > query.limit) return response(items, encode(items.at(-1)!, query), "MORE_RESULTS");
        if (candidates.length > scanLimit) {
          if (!items.length) throw new DraftError(503, "PUBLIC_SEARCH_RETRY_REQUIRED", "搜尋資料正在更新，請重新搜尋");
          return response(items, encode(items.at(-1)!, query), "SCAN_LIMIT");
        }
        return response(items, null, null);
      }, { maxWait: 5000, timeout: 10000 });
    },
  };
}
