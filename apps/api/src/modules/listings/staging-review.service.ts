import { createHash } from "node:crypto";
import argon2 from "argon2";
import { type Listing, type ListingVerificationKind, type Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { createAccountRecoveryLimiter } from "../accounts/recovery-limiter.js";
import type { AuthenticatedSession } from "../auth/require-auth.js";
import type { MediaDependencies } from "../media/draft-media.service.js";
import {
  createListingVerificationEvidenceReader, createListingVerificationService, ListingVerificationError,
  publicationReviewKinds, readListingVerificationBindings, type ListingVerificationReader,
} from "./listing-verification.service.js";
import type { PublicationSafetyReader } from "./publication-evidence.js";
import { readStagingPublicationStorage } from "./staging-publication-storage.js";

const opaqueReference = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/);
const caseSchema = z.object({
  caseReference: opaqueReference,
  listingId: z.uuid(),
  reviewerUserId: z.uuid(),
  policyReference: opaqueReference,
  expiresAt: z.iso.datetime({ precision: 3 }),
  publicationReview: z.literal(true).optional(),
}).strict();
const kinds = ["EMAIL", "PUBLISHER", "PHONE", "LINE", "ADDRESS", ...publicationReviewKinds] as const;
const decisionSchema = z.object({
  expectedRevision: z.number().int().min(1).max(2147483646),
  kind: z.enum(kinds),
  action: z.enum(["APPROVE", "REVOKE"]),
  reference: opaqueReference,
  confirmed: z.literal(true),
  password: z.string().min(1).max(128),
}).strict();

export type StagingReviewConfig = Readonly<z.infer<typeof caseSchema>>;

export function readStagingReviewConfig(raw?: string): StagingReviewConfig | undefined {
  if (raw === undefined) return undefined;
  try {
    if (raw.length > 1024) throw new Error();
    const parsed = caseSchema.parse(JSON.parse(raw));
    if (new Date(parsed.expiresAt).toISOString() !== parsed.expiresAt) throw new Error();
    return Object.freeze(parsed);
  } catch { throw new Error("Invalid staging review case configuration"); }
}

export class StagingReviewError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

class IdenticalDecisionReplay extends Error {}

type Bindings = Awaited<ReturnType<typeof readListingVerificationBindings>>;
type Binding = NonNullable<ReturnType<Bindings["get"]>>;
type ReviewState = "MISSING_INPUT" | "PENDING" | "VERIFIED" | "REVOKED" | "EXPIRED";
const notFound = () => new StagingReviewError(404, "STAGING_REVIEW_NOT_FOUND", "目前無可查核的指定案件");
const conflict = () => new StagingReviewError(409, "STAGING_REVIEW_CONFLICT", "案件或查核版本已更新，請重新讀取後確認");
const inactive = () => new StagingReviewError(409, "STAGING_REVIEW_INVALID_STATE", "目前案件狀態無法執行這個操作");
const invalidPassword = () => new StagingReviewError(403, "STAGING_REVIEW_PASSWORD_INVALID", "無法確認目前登入帳號的密碼");

function caseAuthority(config: StagingReviewConfig) {
  const scope = [config.listingId, config.caseReference, config.policyReference, config.expiresAt];
  if (config.publicationReview) scope.push("publication-review");
  return "staging-review-v1:" + createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

const reviewerSource = (config: StagingReviewConfig) => ({
  sourceType: "REVIEWER" as const, sourceAuthority: caseAuthority(config), sourceActorReference: config.reviewerUserId,
});

const findApproval = (tx: Prisma.TransactionClient, where: Prisma.ListingVerificationDecisionWhereInput, at: Date) =>
  tx.listingVerificationDecision.findFirst({
    where: { ...where, revokesId: null, decidedAt: { lte: at }, recordedAt: { lte: at } },
    orderBy: [{ decidedAt: "desc" }, { sequence: "desc" }],
    include: { revocations: { where: { decidedAt: { lte: at }, recordedAt: { lte: at } }, select: { id: true }, take: 1 } },
  });

/** Manual decisions and current technical facts must both apply to the same protected case. */
export function createStagingPublicationSafetyReader(configuration: StagingReviewConfig, media: MediaDependencies): PublicationSafetyReader {
  const config = caseSchema.parse(configuration);
  const deadline = new Date(config.expiresAt);
  const source = reviewerSource(config);
  return async (tx, row, at) => {
    if (!config.publicationReview || row.id !== config.listingId || row.publisherId === config.reviewerUserId || at >= deadline) return null;
    const bindings = await readListingVerificationBindings(tx, row, true);
    const decisions: string[] = [];
    for (const kind of publicationReviewKinds) {
      const binding = bindings.get(kind);
      if (!binding) return null;
      const approval = await findApproval(tx, { ...binding, ...source }, at);
      if (!approval || approval.revocations.length || approval.expiresAt?.getTime() !== deadline.getTime() ||
        !approval.sourceDecisionReference.startsWith("APPROVE:")) return null;
      decisions.push(approval.id);
    }
    const storage = await readStagingPublicationStorage(tx, row, at, media);
    if (!storage) return null;
    return {
      sourceReference: createHash("sha256").update(JSON.stringify([decisions, storage.sourceReference])).digest("hex"),
      validUntil: deadline,
      checks: { privacy: true, duplicateUnit: true, imageRightsAndAssets: true, capacityAccounting: true, accountAndEntitlementLifecycle: true },
    };
  };
}

/** Reads the verification portion of evidence for one staging case. The independent publication safety reader is still required. */
export function createStagingReviewVerificationReader(configuration: StagingReviewConfig): ListingVerificationReader {
  const config = caseSchema.parse(configuration);
  const deadline = new Date(config.expiresAt);
  const source = { type: "REVIEWER" as const, authority: caseAuthority(config), actorReference: config.reviewerUserId };
  const read = createListingVerificationEvidenceReader(async (_tx, fact) =>
    fact.expiresAt?.getTime() === deadline.getTime() && fact.source.decisionReference.startsWith("APPROVE:"), source);

  return async (tx, row, at) => {
    if (row.id !== config.listingId || row.publisherId === config.reviewerUserId || at >= deadline) return null;
    const reviewer = await tx.user.findFirst({
      where: { id: config.reviewerUserId, isActive: true, accountState: "ACTIVE" }, select: { id: true },
    });
    return reviewer ? read(tx, row, at) : null;
  };
}

export function createStagingReviewService(db: PrismaClient, configuration: StagingReviewConfig, clock = () => new Date()) {
  const config = Object.freeze(caseSchema.parse(configuration));
  const deadline = new Date(config.expiresAt);
  const sourceFilter = reviewerSource(config);
  const authority = sourceFilter.sourceAuthority;
  const reviewer = config.reviewerUserId;
  const attempts = createAccountRecoveryLimiter({ maxAttempts: 12, windowMs: 60_000, maxKeys: 2, previewTtlMs: 60_000 }, clock);

  async function reviewerSession(tx: Prisma.TransactionClient, auth: AuthenticatedSession) {
    if (auth.user.id !== reviewer) throw notFound();
    const session = await tx.authSession.findFirst({
      where: { id: auth.sessionId, userId: reviewer, revokedAt: null, expiresAt: { gt: clock() },
        user: { isActive: true, accountState: "ACTIVE" } },
      select: { user: { select: { passwordHash: true } } },
    });
    if (!session) throw new StagingReviewError(401, "UNAUTHENTICATED", "請重新登入查核帳號");
    return session.user;
  }

  async function listing(tx: Prisma.TransactionClient) {
    const row = await tx.listing.findUnique({ where: { id: config.listingId }, include: {
      publisher: { select: { isActive: true, accountState: true } },
    } });
    if (!row || row.publisherId === reviewer || row.status === "DELETED") throw notFound();
    return row;
  }

  const bindingWhere = (row: Listing, binding: Binding) => ({
    ...binding,
    ...(binding.kind === "ADDRESS" && row.status === "PUBLISHED" ? { boundRevision: row.revision - 1 } : {}),
    ...sourceFilter,
  });

  const latestApproval = (tx: Prisma.TransactionClient, row: Listing, binding: Binding, at: Date) =>
    findApproval(tx, bindingWhere(row, binding), at);

  type Approval = Awaited<ReturnType<typeof latestApproval>>;
  function status(approval: Approval, at: Date): ReviewState {
    if (!approval) return "PENDING";
    if (approval.revocations.length) return "REVOKED";
    if (deadline <= at || (approval.expiresAt && approval.expiresAt <= at)) return "EXPIRED";
    return "VERIFIED";
  }

  async function read(auth: AuthenticatedSession) {
    return db.$transaction(async tx => {
      await reviewerSession(tx, auth);
      const row = await listing(tx);
      const at = clock(), bindings = await readListingVerificationBindings(tx, row, config.publicationReview);
      const check = async (kind: ListingVerificationKind): Promise<ReviewState> => {
        const binding = bindings.get(kind);
        return binding ? status(await latestApproval(tx, row, binding, at), at) : "MISSING_INPUT";
      };
      return {
        caseReference: config.caseReference,
        listingRevision: row.revision,
        listingState: row.status,
        review: { email: await check("EMAIL"), publisher: await check("PUBLISHER"), phone: await check("PHONE"),
          line: await check("LINE"), address: await check("ADDRESS") },
        ...(config.publicationReview ? { publicationReview: {
          privacy: await check("PUBLICATION_PRIVACY"), duplicateUnit: await check("PUBLICATION_DUPLICATE_UNIT"),
          imageRights: await check("PUBLICATION_IMAGE_RIGHTS"),
        } } : {}),
        expiresAt: config.expiresAt,
      };
    }, { isolationLevel: "RepeatableRead" });
  }

  function ensureOpen(at: Date) {
    if (deadline <= at) throw new StagingReviewError(410, "STAGING_REVIEW_EXPIRED", "本次查核驗收期限已結束");
  }

  async function canOpen(auth: AuthenticatedSession) {
    if (auth.user.id !== reviewer || deadline <= clock()) return false;
    try {
      return await db.$transaction(async tx => {
        await reviewerSession(tx, auth);
        await listing(tx);
        return true;
      });
    } catch (error) {
      if (error instanceof StagingReviewError) return false;
      throw error;
    }
  }

  async function decide(auth: AuthenticatedSession, input: unknown) {
    const value = decisionSchema.parse(input);
    const hasApproval = value.action === "APPROVE";
    const decisionReference = `${value.action}:${value.reference}`;
    const subject = await db.$transaction(async tx => {
      const { passwordHash } = await reviewerSession(tx, auth);
      const row = await listing(tx);
      const at = clock();
      ensureOpen(at);
      if (row.revision !== value.expectedRevision) throw conflict();
      const binding = (await readListingVerificationBindings(tx, row, config.publicationReview)).get(value.kind);
      if (!binding) throw inactive();
      const target = hasApproval ? null : await latestApproval(tx, row, binding, at);
      if (!hasApproval && !target) throw inactive();
      return { passwordHash, binding, ownerId: row.publisherId, targetId: target?.id };
    });
    if (!attempts.consume("staging-review", reviewer)) {
      throw new StagingReviewError(429, "STAGING_REVIEW_RATE_LIMITED", "查核操作次數過多，請稍後再試");
    }
    let proof = false;
    if (subject.passwordHash) {
      proof = await argon2.verify(subject.passwordHash, value.password).catch(() => false);
    }
    if (!proof) throw invalidPassword();

    const source = { type: "REVIEWER" as const, authority, actorReference: reviewer, decisionReference };
    const writer = createListingVerificationService(db, async (_tx, fact) =>
      fact.action === value.action && fact.kind === value.kind && fact.ownerId === subject.ownerId &&
      fact.ownerId !== reviewer && fact.scopeId === subject.binding.scopeId && fact.source.type === source.type &&
      fact.source.authority === authority && fact.source.actorReference === reviewer &&
      fact.source.decisionReference === decisionReference && fact.at < deadline, clock);

    const lockActor = async (tx: Prisma.TransactionClient, ownerId: string) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id IN (${reviewer}, ${ownerId}) ORDER BY id FOR UPDATE`;
      const { passwordHash } = await reviewerSession(tx, auth);
      if (passwordHash !== subject.passwordHash) throw invalidPassword();
      const row = await listing(tx);
      const at = clock();
      ensureOpen(at);
      if (row.publisherId !== ownerId || ownerId !== subject.ownerId || row.revision !== value.expectedRevision) throw conflict();
      const binding = (await readListingVerificationBindings(tx, row, config.publicationReview)).get(value.kind);
      if (!binding || binding.subjectDigest !== subject.binding.subjectDigest || binding.scopeId !== subject.binding.scopeId) throw conflict();
      const prior = await tx.listingVerificationDecision.findUnique({ where: {
        sourceType_sourceAuthority_sourceDecisionReference_kind: {
          sourceType: source.type, sourceAuthority: authority, sourceDecisionReference: decisionReference, kind: binding.kind,
        },
      } });
      if (prior) {
        const expected = bindingWhere(row, binding);
        if (prior.ownerId !== expected.ownerId || prior.scopeId !== expected.scopeId || prior.boundRevision !== expected.boundRevision ||
          prior.subjectDigest !== expected.subjectDigest || prior.sourceActorReference !== reviewer ||
          prior.revokesId !== (subject.targetId ?? null)) throw conflict();
        throw new IdenticalDecisionReplay();
      }
      if (hasApproval && (!row.publisher.isActive || row.publisher.accountState !== "ACTIVE" || row.moderationStatus !== "NONE" ||
        (row.status !== "DRAFT" && row.status !== "ARCHIVED"))) throw inactive();
      const current = await latestApproval(tx, row, binding, at);
      if (hasApproval ? status(current, at) === "VERIFIED" : current?.id !== subject.targetId || status(current, at) !== "VERIFIED") throw conflict();
    };

    try {
      const data = { source, decidedAt: clock() };
      if (hasApproval) {
        await writer.approve({ ...subject.binding, listingId: config.listingId, revision: value.expectedRevision },
          { ...data, expiresAt: deadline }, { lockActor });
      } else {
        await writer.revoke(subject.targetId!, data, { lockActor, expected: { listingId: config.listingId, revision: value.expectedRevision }, requireCurrent: true });
      }
    } catch (error) {
      if (error instanceof ListingVerificationError) throw conflict();
      if (!(error instanceof IdenticalDecisionReplay)) throw error;
    }
    return read(auth);
  }

  return { read, decide, canOpen };
}
