BEGIN;

-- Member-private plain-text drafts only. No legacy backfill, public article,
-- platform publication permission, image reference or invented capacity fact.
CREATE TABLE "ArticleDraft" (
  "id" TEXT PRIMARY KEY,
  "ownerId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1 CHECK ("revision" > 0),
  "status" TEXT NOT NULL DEFAULT 'DRAFT' CHECK ("status" IN ('DRAFT', 'TRASHED')),
  "title" TEXT,
  "summary" TEXT,
  "category" TEXT CHECK ("category" IS NULL OR "category" IN ('RENTAL_KNOWLEDGE', 'LIVING', 'OTHER')),
  "bodyText" TEXT,
  "trashedAt" TIMESTAMP(3),
  "recoveryUntil" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ArticleDraft_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ArticleDraft_recovery_state" CHECK (
    ("status" = 'DRAFT' AND "trashedAt" IS NULL AND "recoveryUntil" IS NULL) OR
    ("status" = 'TRASHED' AND "trashedAt" IS NOT NULL AND "recoveryUntil" > "trashedAt")
  )
);
CREATE INDEX "ArticleDraft_ownerId_status_updatedAt_id_idx"
  ON "ArticleDraft"("ownerId", "status", "updatedAt", "id");

CREATE TABLE "ArticleDraftOperation" (
  "id" TEXT PRIMARY KEY,
  "ownerId" TEXT NOT NULL,
  "type" TEXT NOT NULL CHECK ("type" IN ('CREATE_ARTICLE_DRAFT', 'SAVE_ARTICLE_DRAFT', 'TRASH_ARTICLE_DRAFT')),
  "requestKey" TEXT NOT NULL,
  "requestDigest" TEXT NOT NULL,
  "articleId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL CHECK ("revision" > 0),
  "resultStatus" TEXT NOT NULL CHECK ("resultStatus" IN ('DRAFT', 'TRASHED')),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ArticleDraftOperation_ownerId_type_requestKey_key"
  ON "ArticleDraftOperation"("ownerId", "type", "requestKey");
CREATE INDEX "ArticleDraftOperation_articleId_idx" ON "ArticleDraftOperation"("articleId");

COMMIT;
