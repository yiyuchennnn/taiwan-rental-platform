import { createHash } from "node:crypto";
import type { Listing, Prisma } from "@prisma/client";
import { resolveCurrentEntitlement } from "../entitlements/entitlement.service.js";
import type { MediaDependencies } from "../media/draft-media.service.js";
import { readVerifiedListingImageCapacity } from "../media/listing-image-capacity.js";
import { MediaError } from "../media/media-error.js";
import { assessStorageCapacity } from "../media/storage-capacity.js";

/** Reads objective, current staging facts. Privacy, unit review and image rights require a separate reviewer decision. */
export async function readStagingPublicationStorage(
  tx: Prisma.TransactionClient,
  row: Listing,
  at: Date,
  media: MediaDependencies,
): Promise<{ sourceReference: string } | null> {
  if (!Number.isFinite(at.getTime()) || !media.namespace || !media.readEffectiveLimit) return null;
  const owner = await tx.user.findFirst({
    where: { id: row.publisherId, isActive: true, accountState: "ACTIVE" },
    select: { id: true },
  });
  if (!owner || (await resolveCurrentEntitlement(tx, owner.id, at)).status !== "READY") return null;

  const photos = await tx.listingMedia.findMany({
    where: { listingId: row.id },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    select: {
      id: true, sortOrder: true, isCover: true,
      asset: { select: { id: true, displayBytes: true, thumbnailBytes: true, gpsRemovedAt: true } },
    },
  });
  if (photos.length < 3 || photos.length > 30 || photos.filter(photo => photo.isCover).length !== 1) return null;

  const uploads = await tx.mediaUpload.findMany({
    where: {
      id: { in: photos.flatMap(({ asset }) => asset ? [asset.id] : []) },
      ownerId: owner.id, listingId: row.id, namespace: media.namespace, state: "ATTACHED",
      rightsConfirmedAt: { lte: at },
    },
    select: { id: true, inputDigest: true, formalBytes: true, reservedBytes: true, rightsConfirmedAt: true },
  });
  const uploadsById = new Map(uploads.map(upload => [upload.id, upload]));
  const attachedFacts = [];
  for (const photo of photos) {
    const asset = photo.asset;
    if (!asset?.gpsRemovedAt || asset.gpsRemovedAt > at ||
        asset.displayBytes == null || asset.displayBytes <= 0n ||
        asset.thumbnailBytes == null || asset.thumbnailBytes <= 0n) return null;
    const upload = uploadsById.get(asset.id);
    const bytes = asset.displayBytes + asset.thumbnailBytes;
    if (!upload || upload.formalBytes !== bytes || upload.reservedBytes !== bytes) return null;

    attachedFacts.push({
      id: photo.id, sortOrder: photo.sortOrder, isCover: photo.isCover,
      assetId: asset.id, inputDigest: upload.inputDigest,
      displayBytes: asset.displayBytes.toString(), thumbnailBytes: asset.thumbnailBytes.toString(),
      gpsRemovedAt: asset.gpsRemovedAt.toISOString(), rightsConfirmedAt: upload.rightsConfirmedAt.toISOString(),
    });
  }

  try {
    const usage = await readVerifiedListingImageCapacity(tx, owner.id, media.readEffectiveLimit);
    // A later plan downgrade blocks new releases without withdrawing already published, settled images.
    if (row.status !== "PUBLISHED" && !assessStorageCapacity({ ...usage, incomingBytes: 0n }).allowed) return null;
  } catch (error) {
    if (error instanceof MediaError && error.code === "IMAGE_CAPACITY_UNAVAILABLE") return null;
    throw error;
  }

  const sourceReference = createHash("sha256")
    .update(JSON.stringify(["staging-publication-storage-v1", row.id, owner.id, media.namespace, attachedFacts]))
    .digest("hex");
  return { sourceReference };
}
