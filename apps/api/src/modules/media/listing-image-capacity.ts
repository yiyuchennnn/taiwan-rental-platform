import type { Prisma } from "@prisma/client";
import type { MediaDependencies } from "./draft-media.service.js";
import { MediaError } from "./media-error.js";
import { assessStorageCapacity } from "./storage-capacity.js";

export type ListingImageStorageUsage =
  | { status: "KNOWN"; usedBytes: bigint; reservedBytes: bigint; pendingCleanupBytes: bigint }
  | { status: "UNKNOWN" };

/** One snapshot across all listing-image namespaces. Each stored upload is counted once. */
export async function readListingImageStorageUsage(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<ListingImageStorageUsage> {
  // PostgreSQL sums BIGINT as numeric. Return exact decimal strings to avoid a
  // fixed-width cast or loss of precision when the total is converted in JS.
  const [usage] = await tx.$queryRaw<{
    usedBytes: string;
    reservedBytes: string;
    pendingCleanupBytes: string;
    unknown: boolean;
  }[]>`
    WITH account_usage AS (
      SELECT
        COALESCE(SUM(job."formalBytes") FILTER (WHERE job.state IN ('ATTACHED', 'CLEANUP')), 0)::text AS "usedBytes",
        COALESCE(SUM(CASE
          WHEN job.state = 'PENDING' AND replacement."uploadId" IS NULL THEN job."reservedBytes"
          WHEN job.state = 'ATTACHED' AND job."formalBytes" = 0 AND replacement.state = 'AWAITING_CLEANUP'
            THEN GREATEST(job."reservedBytes" - retired."formalBytes", 0)
          ELSE 0
        END), 0)::text AS "reservedBytes",
        COALESCE(SUM(job."formalBytes") FILTER (WHERE job.state = 'CLEANUP'), 0)::text AS "pendingCleanupBytes",
        COALESCE(BOOL_OR((CASE job.state
          WHEN 'PENDING' THEN job."formalBytes" = 0 AND job."reservedBytes" > 0
            AND (replacement."uploadId" IS NULL OR replacement.state = 'PREPARING')
          WHEN 'ATTACHED' THEN asset."displayBytes" > 0 AND asset."thumbnailBytes" > 0
            AND asset."displayBytes"::numeric + asset."thumbnailBytes" = job."reservedBytes"
            AND (replacement."uploadId" IS NULL OR replacement.state IN ('AWAITING_CLEANUP', 'COMPLETE'))
            AND (job."formalBytes" = job."reservedBytes" OR (
              job."formalBytes" = 0 AND replacement.state = 'AWAITING_CLEANUP'
              AND retired.state = 'CLEANUP' AND retired."ownerId" = job."ownerId"
              AND retired."namespace" = job."namespace" AND retired."formalBytes" > 0
            ))
          WHEN 'CLEANUP' THEN job."formalBytes" = 0 OR job."formalBytes" = job."reservedBytes"
        END) IS NOT TRUE), FALSE) AS "invalidJob"
      FROM "MediaUpload" job
      LEFT JOIN "MediaAsset" asset ON asset.id = job.id AND job.state = 'ATTACHED'
      LEFT JOIN "MediaReplacement" replacement ON replacement."uploadId" = job.id
      LEFT JOIN "MediaUpload" retired ON retired.id = replacement."retiredUploadId"
      WHERE job."ownerId" = ${userId} AND job.state IN ('PENDING', 'ATTACHED', 'CLEANUP')
    )
    SELECT "usedBytes", "reservedBytes", "pendingCleanupBytes",
      "invalidJob" OR EXISTS (
        SELECT 1
        FROM "Listing" listing
        JOIN "ListingMedia" media ON media."listingId" = listing.id
        LEFT JOIN "MediaUpload" job ON job.id = media."assetId"
        WHERE listing."publisherId" = ${userId}
          AND (job."ownerId" IS DISTINCT FROM ${userId} OR job.state IS DISTINCT FROM 'ATTACHED')
      ) OR EXISTS (
        SELECT 1
        FROM "MediaUpload" job
        JOIN "ListingMedia" media ON media."assetId" = job.id
        JOIN "Listing" listing ON listing.id = media."listingId"
        WHERE job."ownerId" = ${userId} AND listing."publisherId" <> ${userId}
      ) AS unknown
    FROM account_usage
  `;
  if (!usage || usage.unknown) return { status: "UNKNOWN" };
  return {
    status: "KNOWN",
    usedBytes: BigInt(usage.usedBytes),
    reservedBytes: BigInt(usage.reservedBytes),
    pendingCleanupBytes: BigInt(usage.pendingCleanupBytes),
  };
}

export type ReadEffectiveLimit = (tx: Prisma.TransactionClient, userId: string) => Promise<bigint | null>;

export async function readVerifiedListingImageCapacity(tx: Prisma.TransactionClient, userId: string, readEffectiveLimit?: ReadEffectiveLimit) {
  const limitBytes = await readEffectiveLimit?.(tx, userId);
  if (limitBytes === undefined || limitBytes === null || limitBytes < 0n) {
    throw new MediaError(503, "IMAGE_CAPACITY_UNAVAILABLE", "暫時無法確認圖片容量，請稍後再試");
  }
  const usage = await readListingImageStorageUsage(tx, userId);
  if (usage.status === "UNKNOWN") throw new MediaError(503, "IMAGE_CAPACITY_UNAVAILABLE", "暫時無法確認圖片容量，請稍後再試");
  return { ...usage, limitBytes };
}

/** The upload service calls this under its account lock, including before attachment. */
export function createListingImageCapacityAuthorizer(
  readEffectiveLimit: ReadEffectiveLimit,
): NonNullable<MediaDependencies["authorizeCapacity"]> {
  return async (tx, userId, incomingBytes) => {
    const facts = await readVerifiedListingImageCapacity(tx, userId, readEffectiveLimit);
    const decision = assessStorageCapacity({ ...facts, incomingBytes });
    if (!decision.allowed) {
      throw new MediaError(409, "IMAGE_CAPACITY_EXCEEDED", "圖片容量不足，請確認可用空間後再試");
    }
  };
}
