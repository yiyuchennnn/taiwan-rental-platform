import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { ArticleDraft, ArticleDraftOperation, Prisma, PrismaClient } from "@prisma/client";
import type { AuthenticatedSession } from "../auth/require-auth.js";
import { resolveCurrentEntitlement } from "../entitlements/entitlement.service.js";
import {
  articleDraftDtoSchema, articleDraftOperationReceiptSchema, articleDraftPatchSchema, articleDraftPreviewSchema,
  createArticleDraftSchema, listArticleDraftsSchema, previewArticleDraftSchema, saveArticleDraftSchema,
  publishArticleSchema, publicArticleSchema, transitionArticleSchema, trashArticleDraftSchema,
} from "./article-draft.schema.js";
import {
  ArticleDraftError, articleReleaseFingerprint, privateArticleCoverPath, publicArticleCoverPath,
  readApprovedArticleRelease, readApprovedCover, type ArticleReleaseSource,
} from "./article-publication.service.js";

export { ArticleDraftError } from "./article-publication.service.js";
const fail = (status: number, code: string, message: string): never => { throw new ArticleDraftError(status, code, message); };
const recoveryMs = 30 * 86400 * 1000;
const contentFields = ["title", "summary", "category", "bodyText"] as const;
type OperationType = z.infer<typeof articleDraftOperationReceiptSchema>["type"];
type ArticleDraftPreview = z.infer<typeof articleDraftPreviewSchema>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value)
    .filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
const receipt = (row: ArticleDraftOperation) => articleDraftOperationReceiptSchema.parse({
  id: row.id, type: row.type, state: "COMPLETED", resourceId: row.articleId,
  currentRevision: row.revision, resultStatus: row.resultStatus, safeNextAction: "RELOAD_CONTENT",
});
// Explicit output projection: never serialize an owner, session or request digest.
const dto = (row: ArticleDraft) => articleDraftDtoSchema.parse({
  id: row.id, revision: row.revision, status: row.status, format: "PLAIN_TEXT",
  title: row.title, summary: row.summary, category: row.category, bodyText: row.bodyText,
  ...(row.publicId ? { publicId: row.publicId, firstPublishedAt: row.firstPublishedAt?.toISOString() } : {}),
  ...(row.moderationStatus !== "NONE" ? { moderationStatus: row.moderationStatus } : {}),
  ...(row.archiveReason ? { archiveReason: row.archiveReason } : {}),
  trashedAt: row.trashedAt?.toISOString() ?? null, recoveryUntil: row.recoveryUntil?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
});

const segmenter = new Intl.Segmenter("zh-TW", { granularity: "grapheme" });
function excerpt(body: string) {
  let count = 0;
  for (const { index } of segmenter.segment(body)) if (count++ === 300) return body.slice(0, index).trimEnd();
  return body;
}

function draftPreview(row: ArticleDraft): ArticleDraftPreview {
  type Issue = ArticleDraftPreview["validation"]["issues"][number];
  const issues: Issue[] = [];
  function field<T extends (typeof contentFields)[number]>(key: T) {
    const parsed = articleDraftPatchSchema.shape[key].safeParse(row[key]);
    if (!parsed.success) issues.push({ code: "INVALID_FIELD", path: key });
    else if (key !== "summary" && !parsed.data) issues.push({ code: "REQUIRED_FIELD", path: key });
    return parsed.success ? parsed.data ?? null : null;
  }
  const title = field("title"), summary = field("summary"), category = field("category"), bodyText = field("bodyText");
  return articleDraftPreviewSchema.parse({
    articleId: row.id, revision: row.revision, format: "PLAIN_TEXT", title, category, bodyText,
    summary: summary ?? (bodyText && excerpt(bodyText)),
    summarySource: summary ? "AUTHOR" : bodyText ? "BODY_EXCERPT" : "NONE",
    validation: { confirmedTextRulesPassed: issues.length === 0, publicationAllowed: false, issues },
  });
}

export function createArticleDraftService(db: PrismaClient, clock: () => Date = () => new Date(), source?: ArticleReleaseSource) {
  async function authenticated(tx: Prisma.TransactionClient, auth: AuthenticatedSession) {
    // Shares the account lock with sessions, content writes and account pause.
    // It also serializes two requests competing for the final article draft slot.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=${auth.user.id} FOR UPDATE`;
    const session = await tx.authSession.findFirst({ where: {
      id: auth.sessionId, userId: auth.user.id, revokedAt: null, expiresAt: { gt: clock() },
      user: { isActive: true, accountState: "ACTIVE" },
    }, select: { user: { select: { accountRevision: true } } } });
    if (!session) return fail(401, "UNAUTHENTICATED", "請先登入");
    return session.user.accountRevision;
  }
  async function owned(tx: Prisma.TransactionClient, ownerId: string, id: string) {
    await tx.$queryRaw`SELECT id FROM "ArticleDraft" WHERE id=${id} AND "ownerId"=${ownerId} FOR UPDATE`;
    const row = await tx.articleDraft.findFirst({ where: { id, ownerId } });
    if (!row) return fail(404, "NOT_FOUND", "找不到文章");
    return row;
  }
  function version(row: ArticleDraft, expectedRevision: number) {
    if (row.revision !== expectedRevision)
      fail(409, "REVISION_CONFLICT", "內容已更新，請重新讀取並保留尚未送出的修改");
  }
  async function command(auth: AuthenticatedSession, type: OperationType, rawKey: string,
    target: string | undefined, input: unknown, run: (tx: Prisma.TransactionClient, accountRevision: number) => Promise<ArticleDraft>) {
    const key = z.uuidv4().parse(rawKey).toLowerCase();
    const requestDigest = createHash("sha256").update(canonical({ target: target ?? null, input })).digest("hex");
    return db.$transaction(async tx => {
      const accountRevision = await authenticated(tx, auth);
      const previous = await tx.articleDraftOperation.findUnique({ where: {
        ownerId_type_requestKey: { ownerId: auth.user.id, type, requestKey: key },
      } });
      if (previous) {
        if (previous.requestDigest !== requestDigest)
          fail(409, "IDEMPOTENCY_KEY_REUSED", "操作識別碼已用於不同內容");
        // Replay precedes revision/state checks and returns a safe original receipt,
        // never old text or a resurrected draft after a subsequent trash operation.
        return receipt(previous);
      }
      const row = await run(tx, accountRevision);
      return receipt(await tx.articleDraftOperation.create({ data: {
        ownerId: auth.user.id, type, requestKey: key, requestDigest, articleId: row.id,
        revision: row.revision, resultStatus: row.status,
      } }));
    });
  }

  async function checkSlot(tx: Prisma.TransactionClient, ownerId: string, status: "DRAFT" | "ARCHIVED" | "PUBLISHED", at: Date, excludeId?: string) {
    const entitlement = await resolveCurrentEntitlement(tx, ownerId, at);
    if (entitlement.status !== "READY") return "ENTITLEMENTS_UNAVAILABLE" as const;
    const quota = status === "DRAFT" ? entitlement.quotas.draftArticles : status === "ARCHIVED" ? entitlement.quotas.archivedArticles : entitlement.quotas.publicArticles;
    const count = await tx.articleDraft.count({ where: { ownerId, status, moderationStatus: "NONE", ...(excludeId ? { id: { not: excludeId } } : {}) } });
    return count >= quota ? "CONTENT_QUOTA_EXCEEDED" as const : null;
  }

  function enforceSlot(failure: Awaited<ReturnType<typeof checkSlot>>) {
    if (failure === "ENTITLEMENTS_UNAVAILABLE") fail(503, failure, "會員資格來源需核對");
    if (failure === "CONTENT_QUOTA_EXCEEDED") fail(409, failure, "文章額度已滿，原有資料仍保留");
  }

  async function currentPreview(tx: Prisma.TransactionClient, row: ArticleDraft, accountRevision: number, at: Date) {
    const preview = draftPreview(row);
    const { issues } = preview.validation;
    const proof = row.moderationStatus === "NONE" ? await readApprovedArticleRelease(source, tx,
      { articleId: row.id, ownerId: row.ownerId, revision: row.revision, accountRevision }, at) : null;
    if (row.moderationStatus !== "NONE") issues.push({ code: "ARTICLE_RESTRICTED", path: "publisher" });
    if (!source) {
      issues.push({ code: "ARTICLE_COVER_REQUIRED", path: "cover" }, { code: "PUBLISHER_VERIFICATION_UNAVAILABLE", path: "publisher" });
    } else if (!proof) issues.push({ code: "ARTICLE_RELEASE_UNAVAILABLE", path: "publisher" });
    else {
      preview.coverPath = privateArticleCoverPath(row.id, row.revision);
      const previous = row.status === "PUBLISHED" ? await tx.articlePublication.findUnique({ where: { articleId: row.id }, select: { accountRevision: true } }) : null;
      // A current release already owns its slot. The trusted lifecycle source
      // supplies the applicable retained/expiry facts for that release.
      if (previous?.accountRevision !== accountRevision) {
        const failure = await checkSlot(tx, row.ownerId, "PUBLISHED", at, row.id);
        if (failure) issues.push({ code: failure === "ENTITLEMENTS_UNAVAILABLE" ? "ARTICLE_RELEASE_UNAVAILABLE" : failure, path: "publisher" });
      }
    }
    preview.validation.publicationAllowed = issues.length === 0;
    if (proof && preview.validation.publicationAllowed) preview.previewToken = articleReleaseFingerprint(proof);
    return { preview, proof };
  }

  const removePublication = (tx: Prisma.TransactionClient, articleId: string) => tx.articlePublication.deleteMany({ where: { articleId } });

  async function trash(auth: AuthenticatedSession, rawId: string, key: string, input: unknown) {
    const id = z.uuid().parse(rawId), value = trashArticleDraftSchema.parse(input);
    return command(auth, "TRASH_ARTICLE_DRAFT", key, id, value, async tx => {
      const row = await owned(tx, auth.user.id, id);
      version(row, value.expectedRevision);
      // A repeat confirmation does not restart the original recovery deadline.
      if (row.status === "TRASHED") return row;
      const at = clock();
      await removePublication(tx, id);
      return tx.articleDraft.update({ where: { id }, data: {
        status: "TRASHED", revision: { increment: 1 }, trashedAt: at, archiveReason: null,
        recoveryUntil: new Date(at.getTime() + recoveryMs),
      } });
    });
  }

  return {
    async create(auth: AuthenticatedSession, key: string, input: unknown) {
      const value = createArticleDraftSchema.parse(input);
      return command(auth, "CREATE_ARTICLE_DRAFT", key, undefined, value, async tx => {
        enforceSlot(await checkSlot(tx, auth.user.id, "DRAFT", clock()));
        // Text-only writes add no formal image assets. Do not require an image
        // capacity approval or charge the independent listing draft/archive quota.
        return tx.articleDraft.create({ data: { ownerId: auth.user.id, ...value.draft } });
      });
    },
    async save(auth: AuthenticatedSession, rawId: string, key: string, input: unknown) {
      const id = z.uuid().parse(rawId), value = saveArticleDraftSchema.parse(input);
      return command(auth, "SAVE_ARTICLE_DRAFT", key, id, value, async tx => {
        const row = await owned(tx, auth.user.id, id);
        version(row, value.expectedRevision);
        if (row.status === "TRASHED") return fail(409, "ARTICLE_DRAFT_STATE_CONFLICT", "文章已在回收區，不能直接修改");
        const patch: Prisma.ArticleDraftUpdateInput = {};
        let changed = false;
        for (const field of contentFields) if (Object.hasOwn(value.patch, field) && value.patch[field] !== undefined) {
          const next = value.patch[field]!;
          if (next !== row[field]) { patch[field] = next; changed = true; }
        }
        if (!changed) return row;
        return tx.articleDraft.update({ where: { id }, data: { ...patch, revision: { increment: 1 } } });
      });
    },
    trash,
    async transition(auth: AuthenticatedSession, rawId: string, key: string, input: unknown) {
      const id = z.uuid().parse(rawId), value = transitionArticleSchema.parse(input);
      if (value.action === "trash") return trash(auth, id, key, value);
      return command(auth, "TRANSITION_ARTICLE", key, id, value, async tx => {
        const row = await owned(tx, auth.user.id, id);
        version(row, value.expectedRevision);
        const now = clock();
        const target = value.action === "to-draft" ? "DRAFT" : "ARCHIVED";

        if (value.action === "restore") {
          if (row.status !== "TRASHED" || !row.recoveryUntil || row.recoveryUntil <= now)
            return fail(409, "ARTICLE_DRAFT_STATE_CONFLICT", "此文章已無法在回收區恢復");
        } else if (row.status === "TRASHED") return fail(409, "ARTICLE_DRAFT_STATE_CONFLICT", "請先從回收區恢復文章");
        if (row.status === target) return row;

        // Necessary withdrawal can exceed archive quota. A restricted row keeps
        // its restriction and counts independently of the ordinary archive.
        if (row.moderationStatus !== "NONE" && target === "DRAFT")
          return fail(409, "ARTICLE_RESTRICTED", "文章仍受平台限制，請先查看處置結果");
        if (row.moderationStatus === "NONE" && !(row.status === "PUBLISHED" && target === "ARCHIVED"))
          enforceSlot(await checkSlot(tx, row.ownerId, target, now));
        await removePublication(tx, id);
        return tx.articleDraft.update({ where: { id }, data: {
          status: target, revision: { increment: 1 }, trashedAt: null, recoveryUntil: null,
          archiveReason: target === "DRAFT" ? null : value.action === "restore" ? "RECOVERED" : "MANUAL",
        } });
      });
    },
    async publish(auth: AuthenticatedSession, rawId: string, key: string, input: unknown) {
      const id = z.uuid().parse(rawId), value = publishArticleSchema.parse(input);
      return command(auth, "PUBLISH_ARTICLE", key, id, value, async (tx, accountRevision) => {
        const row = await owned(tx, auth.user.id, id);
        version(row, value.expectedRevision);
        if (row.status === "TRASHED" || row.moderationStatus !== "NONE")
          return fail(409, "ARTICLE_DRAFT_STATE_CONFLICT", "文章目前無法發布");
        const at = clock(), { preview, proof } = await currentPreview(tx, row, accountRevision, at);
        if (!preview.validation.confirmedTextRulesPassed) return fail(409, "ARTICLE_FIELDS_INCOMPLETE", "文章欄位仍需補齊");
        if (preview.validation.issues.some(issue => issue.code === "CONTENT_QUOTA_EXCEEDED")) enforceSlot("CONTENT_QUOTA_EXCEEDED");
        if (!proof || !preview.validation.publicationAllowed) return fail(503, "ARTICLE_RELEASE_UNAVAILABLE", "刊登者資格、圖片或容量仍需核對");
        if (preview.previewToken !== value.previewToken) return fail(409, "PREVIEW_STALE", "文章封面或發布資格已變更，請重新預覽確認");

        const publicId = row.publicId ?? randomUUID(), firstPublishedAt = row.firstPublishedAt ?? at;
        const updated = await tx.articleDraft.update({ where: { id }, data: {
          status: "PUBLISHED", publicId, firstPublishedAt, archiveReason: null, revision: { increment: 1 },
        } });
        const snapshot = publicArticleSchema.parse({
          publicId, revision: updated.revision, format: preview.format, title: preview.title, summary: preview.summary,
          summarySource: preview.summarySource, category: preview.category, bodyText: preview.bodyText,
          firstPublishedAt: firstPublishedAt.toISOString(), publishedAt: at.toISOString(), coverPath: publicArticleCoverPath(publicId),
        });
        const data = { revision: updated.revision, sourceRevision: row.revision, accountRevision, coverAssetId: proof.coverAssetId,
          sourceReference: articleReleaseFingerprint(proof), snapshot, publishedAt: at };
        await tx.articlePublication.upsert({ where: { articleId: id }, create: { publicId, articleId: id, ...data }, update: data });
        return updated;
      });
    },
    async read(auth: AuthenticatedSession, rawId: string) {
      const id = z.uuid().parse(rawId);
      return db.$transaction(async tx => { await authenticated(tx, auth); return dto(await owned(tx, auth.user.id, id)); });
    },
    async preview(auth: AuthenticatedSession, rawId: string, input: unknown) {
      const id = z.uuid().parse(rawId), value = previewArticleDraftSchema.parse(input);
      return db.$transaction(async tx => {
        const accountRevision = await authenticated(tx, auth);
        const row = await owned(tx, auth.user.id, id);
        version(row, value.expectedRevision);
        if (row.status === "TRASHED") return fail(409, "ARTICLE_DRAFT_STATE_CONFLICT", "文章已在回收區，不能直接預覽");
        return (await currentPreview(tx, row, accountRevision, clock())).preview;
      });
    },
    async cover(auth: AuthenticatedSession, rawId: string, revision: number) {
      const id = z.uuid().parse(rawId);
      const read = () => db.$transaction(async tx => {
        const accountRevision = await authenticated(tx, auth);
        const row = await owned(tx, auth.user.id, id);
        version(row, revision);
        if (row.status === "TRASHED" || row.moderationStatus !== "NONE") return fail(404, "NOT_FOUND", "找不到文章封面");
        const proof = await readApprovedArticleRelease(source, tx,
          { articleId: id, ownerId: auth.user.id, revision, accountRevision }, clock());
        if (!proof) return fail(503, "ARTICLE_COVER_UNAVAILABLE", "封面暫時無法讀取");
        return proof;
      });
      const before = await read(), bytes = await readApprovedCover(source, before), after = await read();
      if (articleReleaseFingerprint(before) !== articleReleaseFingerprint(after))
        return fail(409, "PREVIEW_STALE", "文章封面剛變更，請重新預覽");
      return bytes;
    },
    async list(auth: AuthenticatedSession, input: unknown) {
      const query = listArticleDraftsSchema.parse(input);
      return db.$transaction(async tx => {
        await authenticated(tx, auth);
        // Validate cursor ownership and status; a foreign cursor must not expose
        // another member's private content or act as an ordering oracle.
        if (query.cursor && !await tx.articleDraft.findFirst({ where: {
          id: query.cursor, ownerId: auth.user.id, status: query.status,
        }, select: { id: true } })) return fail(404, "NOT_FOUND", "找不到文章");
        const rows = await tx.articleDraft.findMany({ where: { ownerId: auth.user.id, status: query.status },
          orderBy: [{ updatedAt: "desc" }, { id: "asc" }], take: query.limit + 1,
          ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        });
        const page = rows.slice(0, query.limit);
        return { items: page.map(dto), nextCursor: rows.length > query.limit ? page.at(-1)!.id : null };
      });
    },
    async operation(auth: AuthenticatedSession, rawId: string) {
      const id = z.uuid().parse(rawId);
      return db.$transaction(async tx => {
        await authenticated(tx, auth);
        const row = await tx.articleDraftOperation.findFirst({ where: { id, ownerId: auth.user.id } });
        if (!row) return fail(404, "NOT_FOUND", "找不到操作");
        return receipt(row);
      });
    },
  };
}
