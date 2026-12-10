import { createHash, randomUUID } from "node:crypto";
import type {
  Listing,
  ListingVerificationAuthorityType,
  ListingVerificationDecision,
  ListingVerificationKind,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import { readDraftAddress } from "./draft-address.js";
import { lineSchema, phoneSchema } from "./input-rules.js";

export type ListingVerificationSource = {
  type: ListingVerificationAuthorityType;
  authority: string;
  actorReference: string;
  decisionReference: string;
};

type Binding = {
  ownerId: string;
  scopeId: string;
  kind: ListingVerificationKind;
  subjectDigest: string;
  boundRevision: number | null;
};

export type ListingVerificationSourcePolicy = (
  tx: Prisma.TransactionClient,
  fact: Binding & {
    action: "APPROVE" | "REVOKE" | "READ";
    source: ListingVerificationSource;
    decidedAt: Date;
    expiresAt: Date | null;
    revokesId: string | null;
    at: Date;
  },
) => Promise<boolean>;

type Subject = Binding & { listingId: string; revision: number };
type DecisionInput = { source: ListingVerificationSource; decidedAt: Date };
type AuthorityContext = Parameters<ListingVerificationSourcePolicy>[1];
type ReviewActorLock = (tx: Prisma.TransactionClient, ownerId: string) => Promise<void>;

export type ListingVerificationFacts = {
  sourceReference: string;
  validUntil: Date | null;
  checks: { identity: true; contactControl: true; address: true };
  verifiedChannels: { phone: boolean; line: boolean };
};

export type ListingVerificationReader = (
  tx: Prisma.TransactionClient,
  row: Listing,
  at: Date,
) => Promise<ListingVerificationFacts | null>;

export class ListingVerificationError extends Error {
  constructor(public code: "SOURCE_NOT_APPROVED" | "INVALID_DECISION" | "SUBJECT_CHANGED" | "DECISION_CONFLICT") {
    super(code);
  }
}

const KINDS = ["EMAIL", "PUBLISHER", "PHONE", "LINE", "ADDRESS"] as const;
export const publicationReviewKinds = ["PUBLICATION_PRIVACY", "PUBLICATION_DUPLICATE_UNIT", "PUBLICATION_IMAGE_RIGHTS"] as const;
export function isPublicationReviewKind(kind: string): kind is typeof publicationReviewKinds[number] {
  return publicationReviewKinds.some(candidate => candidate === kind);
}

const instant = (value: Date) => value instanceof Date && Number.isFinite(value.getTime());
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function bind(row: Listing, kind: ListingVerificationKind, scopeId: string, value: unknown,
  boundRevision = kind === "ADDRESS" ? row.revision : null): Binding {
  return {
    ownerId: row.publisherId,
    scopeId,
    kind,
    subjectDigest: hash(["listing-verification-v1", row.publisherId, scopeId, kind, value]),
    boundRevision,
  };
}

export async function readListingVerificationBindings(tx: Prisma.TransactionClient, row: Listing, publicationReview = false) {
  const result = new Map<ListingVerificationKind, Binding>();
  const owner = await tx.user.findUnique({ where: { id: row.publisherId }, select: { email: true, isActive: true } });
  if (!owner?.isActive || row.status === "DELETED") return result;
  result.set("EMAIL", bind(row, "EMAIL", row.publisherId, owner.email));

  const role = row.publisherType;
  if (role === "LANDLORD" || (role === "AGENT" && row.companyName) ||
      (role === "AUTHORIZED_REPRESENTATIVE" && row.authorizationDescription)) {
    const scopeId = role === "AUTHORIZED_REPRESENTATIVE" ? row.id : row.publisherId;
    const specific = role === "AGENT" ? row.companyName : role === "AUTHORIZED_REPRESENTATIVE" ? row.authorizationDescription : null;
    result.set("PUBLISHER", bind(row, "PUBLISHER", scopeId, [role, specific]));
  }
  if (phoneSchema.safeParse(row.contactPhone).success) {
    result.set("PHONE", bind(row, "PHONE", row.id, [row.contactPhone, row.contactExtension]));
  }
  if (lineSchema.safeParse(row.contactLine).success) {
    result.set("LINE", bind(row, "LINE", row.id, row.contactLine));
  }

  const { address, addressSource } = await readDraftAddress(tx, row);
  // Publishing advances the revision once while retaining the approved draft content.
  const contentRevision = row.status === "PUBLISHED" ? row.revision - 1 : row.revision;
  const publicationMedia = publicationReview && contentRevision > 0 ? await tx.listingMedia.findMany({
    where: { listingId: row.id },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    select: { id: true, assetId: true, sortOrder: true, isCover: true },
  }) : undefined;
  if (address?.cityCode && address.districtCode && address.addressLine && row.rentalType) {
    const { cityCode, districtCode, addressLine, buildingNumber, roomNumber, roomIdentifierSource, addressKind } = address;
    const unit = [
      addressSource, row.propertyId, cityCode, districtCode, addressLine, buildingNumber, roomNumber,
      roomIdentifierSource, addressKind, row.rentalType, row.floorMode, row.floors, row.floorFrom, row.floorTo,
      row.totalFloors, row.isWholeBuilding, row.authorizationDescription,
    ];
    result.set("ADDRESS", bind(row, "ADDRESS", row.id, unit));
    if (publicationMedia) {
      result.set("PUBLICATION_DUPLICATE_UNIT", bind(row, "PUBLICATION_DUPLICATE_UNIT", row.id, unit, contentRevision));
      result.set("PUBLICATION_PRIVACY", bind(row, "PUBLICATION_PRIVACY", row.id, [
        unit, address.communityName, row.exactAddressConsentAt, row.title, row.description, publicationMedia,
      ], contentRevision));
    }
  }
  if (publicationMedia?.length && publicationMedia.every(media => media.assetId !== null)) {
    result.set("PUBLICATION_IMAGE_RIGHTS", bind(row, "PUBLICATION_IMAGE_RIGHTS", row.id, publicationMedia, contentRevision));
  }
  return result;
}

const sourceOf = (record: ListingVerificationDecision): ListingVerificationSource => ({
  type: record.sourceType,
  authority: record.sourceAuthority,
  actorReference: record.sourceActorReference,
  decisionReference: record.sourceDecisionReference,
});

const bindingOf = ({ ownerId, scopeId, kind, subjectDigest, boundRevision }: ListingVerificationDecision): Binding => ({
  ownerId, scopeId, kind, subjectDigest, boundRevision,
});

/** The supplied policy checks local source authority and capability. It should not make provider calls in a transaction. */
export function createListingVerificationEvidenceReader(
  authorizeSource: ListingVerificationSourcePolicy,
  source?: Pick<ListingVerificationSource, "type" | "authority" | "actorReference">,
): ListingVerificationReader {
  return async (tx: Prisma.TransactionClient, row: Listing, at: Date): Promise<ListingVerificationFacts | null> => {
    if (!instant(at)) return null;
    const bindings = await readListingVerificationBindings(tx, row);
    const applicable = await Promise.all(KINDS.map(async kind => {
      const target = bindings.get(kind);
      if (!target) return null;
      // Publishing increments the already approved draft revision once. Public
      // content has a separate guard for the matching publication projection.
      const revisions = row.status === "PUBLISHED" ? [row.revision, row.revision - 1] : [row.revision];
      const approval = await tx.listingVerificationDecision.findFirst({
        where: {
          ...target,
          ...(source ? { sourceType: source.type, sourceAuthority: source.authority, sourceActorReference: source.actorReference } : {}),
          ...(kind === "ADDRESS" ? { boundRevision: { in: revisions } } : {}),
          revokesId: null,
          decidedAt: { lte: at },
          recordedAt: { lte: at },
        },
        orderBy: [{ decidedAt: "desc" }, { sequence: "desc" }],
        include: { revocations: { where: { decidedAt: { lte: at }, recordedAt: { lte: at } }, select: { id: true }, take: 1 } },
      });
      if (!approval || approval.revocations.length || (approval.expiresAt && approval.expiresAt <= at)) return null;
      const trusted = await authorizeSource(tx, {
        ...bindingOf(approval), action: "READ", source: sourceOf(approval),
        decidedAt: approval.decidedAt, expiresAt: approval.expiresAt, revokesId: null, at,
      });
      return trusted === true ? approval : null;
    }));
    const [email, publisher, phone, line, address] = applicable;
    if (!email || !publisher || (!phone && !line) || !address) return null;
    const relevant = [email, publisher, phone, line, address].filter(record => record !== null);
    const expiry = relevant.flatMap(record => record.expiresAt ? [record.expiresAt.getTime()] : []);
    return {
      sourceReference: `listing-verification-v1:${hash(relevant.map(record => record.id))}`,
      validUntil: expiry.length ? new Date(Math.min(...expiry)) : null,
      checks: { identity: true, contactControl: true, address: true },
      verifiedChannels: { phone: Boolean(phone), line: Boolean(line) },
    };
  };
}

function validDecision({ source, decidedAt, expiresAt, at }: AuthorityContext) {
  const opaque = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
  return (source.type === "REVIEWER" || source.type === "PROVIDER") &&
    [source.authority, source.actorReference, source.decisionReference].every(value => typeof value === "string" && opaque.test(value)) &&
    instant(at) && instant(decidedAt) && decidedAt <= at &&
    (expiresAt === null || (instant(expiresAt) && expiresAt > at));
}

/** Private entry point for a trusted adjudication adapter. Nothing here accepts member requests or evidence files. */
export function createListingVerificationService(
  db: PrismaClient,
  authorizeSource: ListingVerificationSourcePolicy,
  clock: () => Date = () => new Date(),
) {
  async function subject(tx: Prisma.TransactionClient, row: Listing, kind: ListingVerificationKind): Promise<Subject | null> {
    const binding = (await readListingVerificationBindings(tx, row, isPublicationReviewKind(kind))).get(kind);
    return binding ? { ...binding, listingId: row.id, revision: row.revision } : null;
  }

  async function record(tx: Prisma.TransactionClient, input: AuthorityContext) {
    if (!validDecision(input)) throw new ListingVerificationError("INVALID_DECISION");
    if (await authorizeSource(tx, input) !== true) throw new ListingVerificationError("SOURCE_NOT_APPROVED");
    const { source, ownerId, scopeId, kind, subjectDigest, boundRevision, decidedAt, expiresAt, at, revokesId } = input;
    const lookup = { sourceType: source.type, sourceAuthority: source.authority, sourceDecisionReference: source.decisionReference, kind };
    await tx.listingVerificationDecision.createMany({
      data: { ...lookup, id: randomUUID(), ownerId, scopeId, subjectDigest, boundRevision,
        sourceActorReference: source.actorReference, decidedAt, expiresAt, recordedAt: at, revokesId },
      skipDuplicates: true,
    });
    const saved = await tx.listingVerificationDecision.findUniqueOrThrow({
      where: { sourceType_sourceAuthority_sourceDecisionReference_kind: lookup },
    });
    if (saved.ownerId !== ownerId || saved.scopeId !== scopeId || saved.subjectDigest !== subjectDigest ||
        saved.boundRevision !== boundRevision || saved.sourceActorReference !== source.actorReference ||
        saved.decidedAt.getTime() !== decidedAt.getTime() || saved.expiresAt?.getTime() !== expiresAt?.getTime() ||
        saved.revokesId !== revokesId) {
      throw new ListingVerificationError("DECISION_CONFLICT");
    }
    return { decisionId: saved.id };
  }

  return {
    async getSubject(listingId: string, kind: ListingVerificationKind) {
      return db.$transaction(async tx => {
        const row = await tx.listing.findUnique({ where: { id: listingId } });
        return row ? subject(tx, row, kind) : null;
      });
    },
    async approve(expected: Subject, input: DecisionInput & { expiresAt: Date | null }, options: { lockActor?: ReviewActorLock } = {}) {
      return db.$transaction(async tx => {
        await options.lockActor?.(tx, expected.ownerId);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${expected.ownerId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "Listing" WHERE id = ${expected.listingId} AND "publisherId" = ${expected.ownerId} FOR UPDATE`;
        const row = await tx.listing.findFirst({ where: { id: expected.listingId, publisherId: expected.ownerId } });
        const current = row && await subject(tx, row, expected.kind);
        if (!current || current.revision !== expected.revision || current.subjectDigest !== expected.subjectDigest ||
            current.scopeId !== expected.scopeId || current.boundRevision !== expected.boundRevision) {
          throw new ListingVerificationError("SUBJECT_CHANGED");
        }
        return record(tx, {
          ...current, action: "APPROVE", source: input.source, decidedAt: input.decidedAt,
          expiresAt: input.expiresAt, at: clock(), revokesId: null,
        });
      });
    },
    async revoke(decisionId: string, input: DecisionInput, options: {
      lockActor?: ReviewActorLock;
      expected?: { listingId: string; revision: number };
      requireCurrent?: true;
    } = {}) {
      return db.$transaction(async tx => {
        const target = await tx.listingVerificationDecision.findUnique({ where: { id: decisionId } });
        if (!target || target.revokesId || !instant(input.decidedAt) || input.decidedAt < target.decidedAt) {
          throw new ListingVerificationError("INVALID_DECISION");
        }
        await options.lockActor?.(tx, target.ownerId);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${target.ownerId} FOR UPDATE`;
        if (options.expected) {
          const { listingId, revision } = options.expected;
          await tx.$queryRaw`SELECT id FROM "Listing" WHERE id = ${listingId} AND "publisherId" = ${target.ownerId} FOR UPDATE`;
          const row = await tx.listing.findFirst({ where: { id: listingId, publisherId: target.ownerId } });
          const current = row && await subject(tx, row, target.kind);
          if (!current || current.revision !== revision || current.scopeId !== target.scopeId || current.subjectDigest !== target.subjectDigest) {
            throw new ListingVerificationError("SUBJECT_CHANGED");
          }
        }
        if (options.requireCurrent) {
          const latest = await tx.listingVerificationDecision.findFirst({
            where: {
              ...bindingOf(target), sourceType: target.sourceType, sourceAuthority: target.sourceAuthority,
              sourceActorReference: target.sourceActorReference, revokesId: null,
            },
            orderBy: [{ decidedAt: "desc" }, { sequence: "desc" }],
            select: { id: true, revocations: { take: 1, select: { id: true } } },
          });
          if (latest?.id !== target.id || latest.revocations.length) throw new ListingVerificationError("SUBJECT_CHANGED");
        }
        return record(tx, {
          ...bindingOf(target), action: "REVOKE", source: input.source, decidedAt: input.decidedAt,
          at: clock(), expiresAt: null, revokesId: target.id,
        });
      });
    },
  };
}
