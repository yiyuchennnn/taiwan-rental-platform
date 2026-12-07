import type { Listing, Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import type { ListingVerificationReader } from "./listing-verification.service.js";
/** Trusted persisted facts only; no network calls or request-provided approval flags.
 * No runtime reader exists until formal verification/lifecycle services are ready.
 */
export type PublicationEvidenceReader = (
  tx: Prisma.TransactionClient,
  row: Listing,
  at: Date,
) => Promise<{
  revision: number;
  sourceReference: string;
  validUntil: Date | null;
  verifiedChannels?: { phone: boolean; line: boolean };
  checks: {
    identity: true;
    contactControl: true;
    address: true;
    privacy: true;
    duplicateUnit: true;
    imageRightsAndAssets: true;
    capacityAccounting: true;
    accountAndEntitlementLifecycle: true;
  };
} | null>;

type Proof = NonNullable<Awaited<ReturnType<PublicationEvidenceReader>>>;
export type PublicationSafetyReader = (tx: Prisma.TransactionClient, row: Listing, at: Date) => Promise<{
  sourceReference: string;
  validUntil: Date | null;
  checks: Omit<Proof["checks"], "identity" | "contactControl" | "address">;
} | null>;

/** Verification decisions and the remaining safety facts each require an approved source. */
export function createPublicationEvidenceReader(
  verifyListing: ListingVerificationReader,
  readSafety: PublicationSafetyReader,
): PublicationEvidenceReader {
  return async (tx, row, at) => {
    const verified = await verifyListing(tx, row, at);
    if (!verified) return null;
    const safety = await readSafety(tx, row, at);
    if (!safety?.sourceReference.trim()) return null;
    const expiration = Math.min(verified.validUntil?.getTime() ?? Infinity, safety.validUntil?.getTime() ?? Infinity);
    if (Number.isNaN(expiration) || expiration <= at.getTime()) return null;
    const sourceReference = createHash("sha256")
      .update(JSON.stringify([verified.sourceReference, safety.sourceReference])).digest("hex");
    return { revision: row.revision, sourceReference, validUntil: Number.isFinite(expiration) ? new Date(expiration) : null,
      verifiedChannels: verified.verifiedChannels, checks: { ...verified.checks, ...safety.checks } };
  };
}

export function evidenceMatches(
  proof: Awaited<ReturnType<PublicationEvidenceReader>>,
  row: Listing,
  at: Date,
) {
  return Boolean(
    proof &&
      proof.revision === row.revision &&
      proof.sourceReference?.trim() &&
      (proof.verifiedChannels === undefined ||
        (typeof proof.verifiedChannels.phone === "boolean" && typeof proof.verifiedChannels.line === "boolean" &&
          (proof.verifiedChannels.phone || proof.verifiedChannels.line))) &&
      (proof.validUntil === null ||
        (proof.validUntil instanceof Date &&
          Number.isFinite(proof.validUntil.getTime()) &&
          proof.validUntil > at)) &&
      proof.checks &&
      [
        "identity",
        "contactControl",
        "address",
        "privacy",
        "duplicateUnit",
        "imageRightsAndAssets",
        "capacityAccounting",
        "accountAndEntitlementLifecycle",
      ].every((k) => proof.checks[k as keyof typeof proof.checks] === true),
  );
}
