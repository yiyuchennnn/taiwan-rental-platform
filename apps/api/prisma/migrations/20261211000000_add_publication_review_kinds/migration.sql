BEGIN;

ALTER TYPE "ListingVerificationKind" ADD VALUE 'PUBLICATION_PRIVACY';
ALTER TYPE "ListingVerificationKind" ADD VALUE 'PUBLICATION_DUPLICATE_UNIT';
ALTER TYPE "ListingVerificationKind" ADD VALUE 'PUBLICATION_IMAGE_RIGHTS';

-- Compare the labels as text because PostgreSQL cannot use new enum values
-- directly until the transaction that added them commits.
ALTER TABLE "ListingVerificationDecision"
  DROP CONSTRAINT "ListingVerificationDecision_id_binding",
  ADD CONSTRAINT "ListingVerificationDecision_id_binding" CHECK (
    "subjectDigest" ~ '^[0-9a-f]{64}$' AND
    CASE WHEN "kind"::text IN ('ADDRESS', 'PUBLICATION_PRIVACY', 'PUBLICATION_DUPLICATE_UNIT', 'PUBLICATION_IMAGE_RIGHTS')
      THEN "boundRevision" IS NOT NULL AND "boundRevision" > 0
      ELSE "boundRevision" IS NULL
    END
  );

COMMIT;
