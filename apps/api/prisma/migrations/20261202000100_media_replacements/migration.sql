BEGIN;

CREATE TABLE "MediaReplacement" (
  "uploadId" TEXT PRIMARY KEY REFERENCES "MediaUpload"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "mediaId" TEXT NOT NULL,
  "retiredUploadId" TEXT UNIQUE REFERENCES "MediaUpload"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "baselineUsedBytes" BIGINT NOT NULL CHECK ("baselineUsedBytes" >= 0),
  "state" TEXT NOT NULL CHECK ("state" IN ('PREPARING', 'AWAITING_CLEANUP', 'COMPLETE', 'FAILED')),
  CONSTRAINT "MediaReplacement_retirement_state_check" CHECK (
    "state" <> 'AWAITING_CLEANUP' OR "retiredUploadId" IS NOT NULL
  ),
  CONSTRAINT "MediaReplacement_distinct_uploads_check" CHECK ("uploadId" <> "retiredUploadId")
);

CREATE INDEX "MediaUpload_namespace_state_id_idx" ON "MediaUpload"("namespace", "state", "id");

COMMIT;
