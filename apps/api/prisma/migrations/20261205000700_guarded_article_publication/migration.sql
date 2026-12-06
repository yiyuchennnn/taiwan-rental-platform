BEGIN;

ALTER TABLE "ArticleDraft"
  ADD COLUMN "publicId" TEXT,
  ADD COLUMN "firstPublishedAt" TIMESTAMP(3),
  ADD COLUMN "moderationStatus" "ModerationStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "archiveReason" TEXT,
  DROP CONSTRAINT "ArticleDraft_status_check",
  DROP CONSTRAINT "ArticleDraft_recovery_state",
  ADD CONSTRAINT "ArticleDraft_status_check" CHECK ("status" IN ('DRAFT', 'PUBLISHED', 'ARCHIVED', 'TRASHED')),
  ADD CONSTRAINT "ArticleDraft_recovery_state" CHECK (
    ("status" <> 'TRASHED' AND "trashedAt" IS NULL AND "recoveryUntil" IS NULL) OR
    ("status" = 'TRASHED' AND "trashedAt" IS NOT NULL AND "recoveryUntil" IS NOT NULL AND "recoveryUntil" > "trashedAt")
  ),
  ADD CONSTRAINT "ArticleDraft_public_identity" CHECK (
    ("publicId" IS NULL AND "firstPublishedAt" IS NULL AND "status" <> 'PUBLISHED') OR
    ("publicId" IS NOT NULL AND "firstPublishedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "ArticleDraft_archive_reason" CHECK (
    ("status" = 'ARCHIVED' AND "archiveReason" IS NOT NULL AND "archiveReason" IN ('MANUAL', 'ACCOUNT_SELF_PAUSE', 'RECOVERED')) OR
    ("status" <> 'ARCHIVED' AND "archiveReason" IS NULL)
  );
CREATE UNIQUE INDEX "ArticleDraft_publicId_key" ON "ArticleDraft"("publicId");

ALTER TABLE "ArticleDraftOperation"
  DROP CONSTRAINT "ArticleDraftOperation_type_check",
  DROP CONSTRAINT "ArticleDraftOperation_resultStatus_check",
  ADD CONSTRAINT "ArticleDraftOperation_type_check" CHECK ("type" IN (
    'CREATE_ARTICLE_DRAFT', 'SAVE_ARTICLE_DRAFT', 'TRASH_ARTICLE_DRAFT', 'PUBLISH_ARTICLE', 'TRANSITION_ARTICLE'
  )),
  ADD CONSTRAINT "ArticleDraftOperation_resultStatus_check" CHECK ("resultStatus" IN ('DRAFT', 'PUBLISHED', 'ARCHIVED', 'TRASHED'));

CREATE TABLE "ArticlePublication" (
  "publicId" TEXT PRIMARY KEY,
  "articleId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL CHECK ("revision" > 0),
  "sourceRevision" INTEGER NOT NULL CHECK ("sourceRevision" > 0 AND "sourceRevision" < "revision"),
  "accountRevision" INTEGER NOT NULL CHECK ("accountRevision" > 0),
  "coverAssetId" TEXT NOT NULL,
  "sourceReference" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "publishedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ArticlePublication_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "ArticleDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ArticlePublication_articleId_key" ON "ArticlePublication"("articleId");
CREATE INDEX "ArticlePublication_publishedAt_publicId_idx" ON "ArticlePublication"("publishedAt", "publicId");

ALTER TABLE "AccountLifecycleEvent" ADD COLUMN "affectedArticleIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

COMMIT;
