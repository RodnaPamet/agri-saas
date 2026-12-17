-- #3525 — nitrate vulnerable zone coverage per parcel.
--
-- GLOBAL tables (no tenantId, no RLS), like "CadastreLookupParcel": the zone
-- boundary is public open data, identical for every farm. Additive only — the
-- previous image never reads them or the two new "Parcel" columns, so no
-- inverse script is needed.

-- AlterTable
ALTER TABLE "Parcel" ADD COLUMN "nvzDeclaredInZone" BOOLEAN,
ADD COLUMN "nvzDeclaredAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "NitrateZoneDesignation" (
    "id" TEXT NOT NULL,
    "orderRef" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "fileSha256" TEXT NOT NULL,
    "validFrom" TIMESTAMP(3) NOT NULL,
    "validUntil" TIMESTAMP(3) NOT NULL,
    "current" BOOLEAN NOT NULL DEFAULT false,
    "partCount" INTEGER NOT NULL DEFAULT 0,
    "areaKm2" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "loadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NitrateZoneDesignation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NitrateZonePart" (
    "id" TEXT NOT NULL,
    "designationId" TEXT NOT NULL,
    "zoneName" TEXT NOT NULL,
    "geometry" geometry(Polygon, 4326),

    CONSTRAINT "NitrateZonePart_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "NitrateZoneDesignation_orderRef_key" ON "NitrateZoneDesignation"("orderRef");

-- At most one current designation. Coverage reads `WHERE current`, so two
-- would answer from whichever the planner met first.
CREATE UNIQUE INDEX "NitrateZoneDesignation_one_current" ON "NitrateZoneDesignation"("current") WHERE "current";

CREATE INDEX "NitrateZonePart_designationId_idx" ON "NitrateZonePart"("designationId");

-- The coverage read: pieces whose box meets the parcel's.
CREATE INDEX "NitrateZonePart_geometry_gist" ON "NitrateZonePart" USING GIST ("geometry");

-- AddForeignKey
ALTER TABLE "NitrateZonePart" ADD CONSTRAINT "NitrateZonePart_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "NitrateZoneDesignation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
