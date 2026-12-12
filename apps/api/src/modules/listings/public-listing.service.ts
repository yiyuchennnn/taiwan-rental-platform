import type { Prisma, PrismaClient } from "@prisma/client";
import { publicListingSchema } from "./public-listing.schema.js";
import { evidenceMatches, type PublicationEvidenceReader } from "./publication-evidence.js";
import { DraftError } from "./draft.service.js";
import { readPublicListingDetails } from "./public-listing-details.js";

/** One fail-closed public guard shared by detail, images and search. */
async function readPublicProjection(
  tx: Prisma.TransactionClient,
  publicId: string,
  evidence?: PublicationEvidenceReader,
) {
  const projection = await tx.listingPublication.findUnique({
    where: { publicId },
  });
  const row = projection
    ? await tx.listing.findFirst({
        where: {
          id: projection.listingId,
          status: "PUBLISHED",
          moderationStatus: "NONE",
          publisher: { isActive: true },
        },
      })
    : null;
  if (!projection || !row || row.revision !== projection.revision)
    throw new DraftError(404, "NOT_FOUND", "目前未提供此房源");
  const validated = publicListingSchema.safeParse(projection.snapshot);
  if (
    !validated.success ||
    validated.data.publicId !== publicId ||
    validated.data.revision !== projection.revision ||
    validated.data.images.some(
      (image) =>
        image.displayPath !==
          `/api/v1/listings/${publicId}/images/${image.id}/display` ||
        image.thumbnailPath !==
          `/api/v1/listings/${publicId}/images/${image.id}/thumbnail`,
    )
  )
    throw new DraftError(
      503,
      "PUBLIC_PROJECTION_INVALID",
      "公開資料需重新核對",
    );
  const location = validated.data.cityCode;
  const city =
    typeof location === "string"
      ? await tx.city.findUnique({
          where: { code: location },
          select: { publicationPolicy: true },
        })
      : null;
  if (!city || !["OPEN", "STOP_NEW"].includes(city.publicationPolicy))
    throw new DraftError(404, "NOT_FOUND", "目前未提供此地區房源");
  const now = new Date(),
    proof = await evidence?.(tx, row, now);
  if (!evidenceMatches(proof ?? null, row, now))
    throw new DraftError(
      503,
      "PUBLICATION_EVIDENCE_UNAVAILABLE",
      "公開資格需重新核對",
    );
  const snapshot = validated.data;
  if (proof?.verifiedChannels) {
    snapshot.contactPhone = proof.verifiedChannels.phone && snapshot.contactPhone === row.contactPhone ? snapshot.contactPhone : null;
    snapshot.contactLine = proof.verifiedChannels.line && snapshot.contactLine === row.contactLine ? snapshot.contactLine : null;
    if (!snapshot.contactPhone && !snapshot.contactLine) {
      throw new DraftError(503, "PUBLICATION_EVIDENCE_UNAVAILABLE", "公開資格需重新核對");
    }
  }
  return { row, projection: { ...projection, snapshot } };
}

export async function readGuardedPublicListing(
  db: PrismaClient | Prisma.TransactionClient,
  publicId: string,
  evidence?: PublicationEvidenceReader,
) {
  const read = async (tx: Prisma.TransactionClient) =>
    (await readPublicProjection(tx, publicId, evidence)).projection;
  return "$transaction" in db ? db.$transaction(read) : read(db);
}

export async function readPublicListingDetail(db: PrismaClient, publicId: string, evidence?: PublicationEvidenceReader) {
  // Keep related details on the same published revision if an edit or takedown runs concurrently.
  return db.$transaction(async tx => {
    const { row, projection } = await readPublicProjection(tx, publicId, evidence);
    return { ...projection.snapshot, details: await readPublicListingDetails(tx, row) };
  }, { isolationLevel: "RepeatableRead" });
}
