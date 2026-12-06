BEGIN;

CREATE TYPE "ListingVerificationKind" AS ENUM ('EMAIL', 'PUBLISHER', 'PHONE', 'LINE', 'ADDRESS');
CREATE TYPE "ListingVerificationAuthorityType" AS ENUM ('REVIEWER', 'PROVIDER');

CREATE TABLE "ListingVerificationDecision" (
    "id" TEXT PRIMARY KEY,
    "sequence" BIGSERIAL NOT NULL UNIQUE,
    "ownerId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "kind" "ListingVerificationKind" NOT NULL,
    "subjectDigest" TEXT NOT NULL,
    "boundRevision" INTEGER,
    "sourceType" "ListingVerificationAuthorityType" NOT NULL,
    "sourceAuthority" TEXT NOT NULL,
    "sourceActorReference" TEXT NOT NULL,
    "sourceDecisionReference" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokesId" TEXT REFERENCES "ListingVerificationDecision"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ListingVerificationDecision_id_binding" CHECK (
      "subjectDigest" ~ '^[0-9a-f]{64}$' AND
      (("kind" = 'ADDRESS' AND "boundRevision" IS NOT NULL AND "boundRevision" > 0)
        OR ("kind" <> 'ADDRESS' AND "boundRevision" IS NULL))
    ),
    CONSTRAINT "ListingVerificationDecision_time_boundaries" CHECK (
      "decidedAt" <= "recordedAt" AND
      ("expiresAt" IS NULL OR ("revokesId" IS NULL AND "expiresAt" > "decidedAt"))
    ),
    CONSTRAINT "ListingVerificationDecision_revokes_other" CHECK ("revokesId" IS NULL OR "revokesId" <> "id")
);

CREATE UNIQUE INDEX "ListingVerificationDecision_source_key"
  ON "ListingVerificationDecision"("sourceType", "sourceAuthority", "sourceDecisionReference", "kind");
CREATE INDEX "ListingVerificationDecision_current_idx"
  ON "ListingVerificationDecision"("ownerId", "scopeId", "kind", "subjectDigest", "decidedAt", "sequence");
CREATE INDEX "ListingVerificationDecision_revokesId_decidedAt_idx"
  ON "ListingVerificationDecision"("revokesId", "decidedAt");

COMMIT;
