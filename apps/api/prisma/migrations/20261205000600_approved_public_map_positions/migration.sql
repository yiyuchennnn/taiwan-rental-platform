-- This migration introduces independent public data only. It does not derive an
-- area or point from the private Property table, or approve a map release.
CREATE TABLE "PublicMapRelease" (
    "authority" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    CONSTRAINT "PublicMapRelease_pkey" PRIMARY KEY ("authority", "revision"),
    CONSTRAINT "PublicMapRelease_valid_identifiers" CHECK (
        "authority" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'
        AND "revision" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'
    ),
    CONSTRAINT "PublicMapRelease_valid_revocation" CHECK (
        "revokedAt" IS NULL OR ("approvedAt" IS NOT NULL AND "revokedAt" >= "approvedAt")
    )
);

CREATE TABLE "PublicMapArea" (
    "id" TEXT NOT NULL,
    "authority" TEXT NOT NULL,
    "sourceRevision" TEXT NOT NULL,
    "latitude" DECIMAL(10,7) NOT NULL,
    "longitude" DECIMAL(10,7) NOT NULL,
    "west" DECIMAL(10,7) NOT NULL,
    "south" DECIMAL(10,7) NOT NULL,
    "east" DECIMAL(10,7) NOT NULL,
    "north" DECIMAL(10,7) NOT NULL,
    CONSTRAINT "PublicMapArea_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PublicMapArea_valid_id" CHECK ("id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
    CONSTRAINT "PublicMapArea_valid_bounds" CHECK (
        "west" >= -180 AND "east" <= 180 AND "west" < "east"
        AND "south" >= -90 AND "north" <= 90 AND "south" < "north"
        AND "longitude" BETWEEN "west" AND "east"
        AND "latitude" BETWEEN "south" AND "north"
    ),
    CONSTRAINT "PublicMapArea_authority_sourceRevision_fkey"
      FOREIGN KEY ("authority", "sourceRevision") REFERENCES "PublicMapRelease"("authority", "revision")
      ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "PublicMapArea_authority_sourceRevision_id_key" ON "PublicMapArea"("authority", "sourceRevision", "id");
CREATE INDEX "PublicMapArea_authority_sourceRevision_longitude_latitude_idx" ON "PublicMapArea"("authority", "sourceRevision", "longitude", "latitude");

CREATE TABLE "PublicMapAssignment" (
    "authority" TEXT NOT NULL,
    "sourceRevision" TEXT NOT NULL,
    "publicId" TEXT NOT NULL,
    "publicationRevision" INTEGER NOT NULL,
    "areaId" TEXT NOT NULL,
    CONSTRAINT "PublicMapAssignment_pkey" PRIMARY KEY ("authority", "sourceRevision", "publicId", "publicationRevision"),
    CONSTRAINT "PublicMapAssignment_positive_revision" CHECK ("publicationRevision" > 0),
    CONSTRAINT "PublicMapAssignment_area_release_fkey"
      FOREIGN KEY ("authority", "sourceRevision", "areaId") REFERENCES "PublicMapArea"("authority", "sourceRevision", "id")
      ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT "PublicMapAssignment_publicId_fkey"
      FOREIGN KEY ("publicId") REFERENCES "ListingPublication"("publicId") ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE INDEX "PublicMapAssignment_publicId_idx" ON "PublicMapAssignment"("publicId");
CREATE INDEX "PublicMapAssignment_authority_sourceRevision_areaId_idx" ON "PublicMapAssignment"("authority", "sourceRevision", "areaId");
