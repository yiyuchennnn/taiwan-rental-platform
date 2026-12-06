BEGIN;

CREATE TYPE "AccountState" AS ENUM ('ACTIVE', 'SELF_PAUSED', 'RESTRICTED');
CREATE TYPE "AccountLifecycleAction" AS ENUM ('PAUSE_PREVIEW', 'SELF_PAUSE', 'SELF_RESUME');

ALTER TABLE "User"
  ADD COLUMN "accountState" "AccountState" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "accountRevision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "selfPausedAt" TIMESTAMP(3);

-- An existing inactive account is not evidence of a voluntary pause.
UPDATE "User" SET "accountState" = 'RESTRICTED' WHERE "isActive" = false;

CREATE TABLE "AccountLifecycleEvent" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "action" "AccountLifecycleAction" NOT NULL,
  "fromState" "AccountState" NOT NULL,
  "toState" "AccountState" NOT NULL,
  "revision" INTEGER NOT NULL,
  "actorSessionId" TEXT,
  "requestKey" TEXT,
  "requestDigest" TEXT,
  "contextDigest" TEXT,
  "expiresAt" TIMESTAMP(3),
  "affectedListingIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "revokedSessions" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AccountLifecycleEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AccountLifecycleEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "AccountLifecycleEvent_revision_check" CHECK ("revision" > 0),
  CONSTRAINT "AccountLifecycleEvent_revoked_check" CHECK ("revokedSessions" >= 0)
);
CREATE UNIQUE INDEX "AccountLifecycleEvent_userId_action_requestKey_key" ON "AccountLifecycleEvent"("userId", "action", "requestKey");
CREATE INDEX "AccountLifecycleEvent_userId_createdAt_idx" ON "AccountLifecycleEvent"("userId", "createdAt");

CREATE FUNCTION "protect_account_lifecycle_event"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Account lifecycle events are append-only';
END;
$$;
CREATE TRIGGER "AccountLifecycleEvent_append_only"
  BEFORE UPDATE OR DELETE ON "AccountLifecycleEvent"
  FOR EACH ROW EXECUTE FUNCTION "protect_account_lifecycle_event"();

COMMIT;
