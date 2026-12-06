import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { publicArticleCardSchema, publicArticleQuerySchema, publicArticleSchema } from "./article-draft.schema.js";

export class ArticleDraftError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export type ArticleReleaseSubject = {
  articleId: string;
  ownerId: string;
  // Source work revision confirmed by the publisher; independent of later edits.
  revision: number;
  accountRevision: number;
};

export type ArticleReleaseProof = ArticleReleaseSubject & {
  sourceReference: string;
  validUntil: Date | null;
  coverAssetId: string;
  coverDigest: string;
  checks: {
    publisherApproved: true;
    coverRightsAndBytes: true;
    capacitySettled: true;
    accountAndEntitlementLifecycle: true;
  };
};

/** Approved persisted facts only. An installation supplies the approved member
 * and cover authority. Revoked facts, including formerly restricted releases,
 * must not be reinstated through the old reference. No request supplies proof. */
export type ArticleReleaseSource = {
  readProof(tx: Prisma.TransactionClient, subject: ArticleReleaseSubject, at: Date): Promise<ArticleReleaseProof | null>;
  readCover(proof: ArticleReleaseProof): Promise<Buffer | null>;
};

export const publicArticleCoverPath = (publicId: string) => `/api/v1/articles/${publicId}/cover`;
export const privateArticleCoverPath = (id: string, revision: number) => `/api/v1/me/articles/${id}/cover?revision=${revision}`;

export async function readApprovedArticleRelease(source: ArticleReleaseSource | undefined, tx: Prisma.TransactionClient,
  subject: ArticleReleaseSubject, at: Date) {
  const proof = await source?.readProof(tx, subject, at);
  if (!proof || proof.articleId !== subject.articleId || proof.ownerId !== subject.ownerId || proof.revision !== subject.revision ||
    proof.accountRevision !== subject.accountRevision || typeof proof.sourceReference !== "string" || !proof.sourceReference.trim() ||
    proof.sourceReference.length > 512 || typeof proof.coverAssetId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(proof.coverAssetId) ||
    typeof proof.coverDigest !== "string" || !/^[a-f0-9]{64}$/.test(proof.coverDigest) ||
    (proof.validUntil !== null && (!(proof.validUntil instanceof Date) || !(proof.validUntil > at))) ||
    proof.checks?.publisherApproved !== true || proof.checks?.coverRightsAndBytes !== true || proof.checks?.capacitySettled !== true ||
    proof.checks?.accountAndEntitlementLifecycle !== true) return null;
  return proof;
}

export function articleReleaseFingerprint(proof: ArticleReleaseProof) {
  return createHash("sha256").update(JSON.stringify([
    proof.articleId, proof.ownerId, proof.revision, proof.accountRevision, proof.sourceReference, proof.coverAssetId, proof.coverDigest,
  ])).digest("hex");
}

export async function readApprovedCover(source: ArticleReleaseSource | undefined, proof: ArticleReleaseProof) {
  const bytes = await source?.readCover(proof);
  if (!bytes || bytes.length < 12 || bytes.length > 10_000_000 || bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WEBP" || createHash("sha256").update(bytes).digest("hex") !== proof.coverDigest)
    throw new ArticleDraftError(503, "ARTICLE_COVER_UNAVAILABLE", "封面暫時無法讀取");
  return bytes;
}

const notFound = () => new ArticleDraftError(404, "NOT_FOUND", "找不到公開文章");
const unavailable = () => new ArticleDraftError(503, "ARTICLE_RELEASE_UNAVAILABLE", "公開文章的資格或封面需重新核對");

export function createPublicArticleService(db: PrismaClient, source?: ArticleReleaseSource, clock = () => new Date()) {
  const read = async (publicId: string) => db.$transaction(async tx => {
    if (!source) throw unavailable();
    const initial = await tx.articlePublication.findUnique({ where: { publicId }, select: {
      articleId: true, article: { select: { ownerId: true } },
    } });
    if (!initial) throw notFound();
    const ownerId = initial.article.ownerId;
    // Same ordering as private writes. Read after locking to see a completed
    // withdrawal, moderation change or account suspension before reusing proof.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=${ownerId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "ArticleDraft" WHERE id=${initial.articleId} FOR SHARE`;
    const published = await tx.articlePublication.findUnique({ where: { publicId }, include: { article: {
      select: { ownerId: true, publicId: true, status: true, firstPublishedAt: true, moderationStatus: true, owner: {
        select: { isActive: true, accountState: true, accountRevision: true },
      } },
    } } });
    const article = published?.article, owner = article?.owner;
    if (!published || !article || article.ownerId !== ownerId || article.publicId !== publicId || article.status !== "PUBLISHED" ||
      article.moderationStatus !== "NONE" || !owner?.isActive || owner.accountState !== "ACTIVE" ||
      owner.accountRevision !== published.accountRevision) throw notFound();

    const parsed = publicArticleSchema.safeParse(published.snapshot);
    if (!parsed.success || parsed.data.publicId !== publicId || parsed.data.revision !== published.revision ||
      parsed.data.firstPublishedAt !== article.firstPublishedAt?.toISOString() || parsed.data.publishedAt !== published.publishedAt.toISOString() ||
      parsed.data.coverPath !== publicArticleCoverPath(publicId)) throw unavailable();
    const proof = await readApprovedArticleRelease(source, tx, {
      articleId: published.articleId, ownerId, revision: published.sourceRevision, accountRevision: published.accountRevision,
    }, clock());
    if (!proof || articleReleaseFingerprint(proof) !== published.sourceReference || proof.coverAssetId !== published.coverAssetId)
      throw unavailable();
    return { article: parsed.data, proof };
  });

  return {
    async read(publicId: string) { return (await read(publicId)).article; },
    async list(rawQuery: unknown) {
      const query = publicArticleQuerySchema.parse(rawQuery);
      if (!source) throw unavailable();
      if (query.cursor) await read(query.cursor);
      // Bounded overscan can skip stale projections without exposing their IDs.
      const candidates = await db.articlePublication.findMany({
        select: { publicId: true }, where: { article: { status: "PUBLISHED", moderationStatus: "NONE", owner: { isActive: true, accountState: "ACTIVE" } } },
        orderBy: [{ publishedAt: "desc" }, { publicId: "asc" }],
        take: 41, ...(query.cursor ? { cursor: { publicId: query.cursor }, skip: 1 } : {}),
      });
      const items = [];
      let incomplete = candidates.length > 40, consumed = 0;
      for (const { publicId } of candidates.slice(0, 40)) {
        try {
          const { bodyText: _bodyText, ...card } = (await read(publicId)).article;
          items.push(publicArticleCardSchema.parse(card));
        } catch (error) {
          if (!(error instanceof ArticleDraftError) || ![404, 503].includes(error.status)) throw error;
          incomplete ||= error.status === 503;
        }
        consumed++;
        if (items.length === query.limit) break;
      }
      return { items, incomplete, nextCursor: candidates.length > consumed ? items.at(-1)?.publicId ?? null : null };
    },
    async cover(publicId: string) {
      const before = await read(publicId);
      const bytes = await readApprovedCover(source, before.proof);
      const after = await read(publicId);
      if (after.article.revision !== before.article.revision || articleReleaseFingerprint(after.proof) !== articleReleaseFingerprint(before.proof))
        throw unavailable();
      return bytes;
    },
  };
}
