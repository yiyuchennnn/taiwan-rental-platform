-- Add a durable formal-use fact without treating historical storage uncertainty
-- as free space. No default: unknown historical records must remain unknown.
ALTER TABLE "MediaUpload" ADD COLUMN "formalBytes" BIGINT;

ALTER TABLE "MediaUpload"
  ADD CONSTRAINT "MediaUpload_formalBytes_nonnegative"
  CHECK ("formalBytes" IS NULL OR "formalBytes" >= 0);

CREATE INDEX "MediaUpload_ownerId_state_idx"
  ON "MediaUpload"("ownerId", "state");

-- PENDING has not attached a formal asset; its bytes remain an upload reserve.
UPDATE "MediaUpload" SET "formalBytes" = 0 WHERE "state" = 'PENDING';

-- Only the two authoritative, positive variant measurements can prove a legacy
-- ATTACHED job's formal size. Cast before addition so malformed extreme values
-- cannot overflow bigint and abort the migration. The proven reservation is
-- already bigint, so assigning it does not truncate the numeric sum.
UPDATE "MediaUpload" AS upload
SET "formalBytes" = upload."reservedBytes"
FROM "MediaAsset" AS asset
WHERE upload."state" = 'ATTACHED'
  AND asset."id" = upload."id"
  AND asset."displayBytes" > 0
  AND asset."thumbnailBytes" > 0
  AND asset."displayBytes"::numeric + asset."thumbnailBytes"::numeric
      = upload."reservedBytes"::numeric;

-- CLEANUP may originate from a failed PENDING upload or a formerly attached
-- asset whose MediaAsset row was removed. Leave it null until trusted storage
-- reconciliation establishes its history. DELETED history is also not guessed.
