-- #3307 — the cadastre lookup by identifier reads КАИС OpenData now, not the
-- АГКК ArcGIS layer (which answers 403 to every query from production:
-- #3314, #3325). A settlement's «поземлени имоти» archive is parsed ONCE by
-- the `cadastre-lookup-index` job and its parcels land here, reprojected to
-- WGS84, so a lookup is an indexed read rather than a shapefile parse.
--
-- GLOBAL tables (no tenantId, no RLS), like "CadastreArchive" and
-- "CadastreOwner": the archive is public open data, identical for every
-- tenant. Additive only — the previous image never reads them, so no inverse
-- script is needed.

-- CreateTable
CREATE TABLE "CadastreLookupParcel" (
    "id" TEXT NOT NULL,
    "cadastralId" TEXT NOT NULL,
    "ekatte" TEXT NOT NULL,
    "geometry" JSONB,
    "nusetype" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CadastreLookupParcel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CadastreLookupSettlement" (
    "id" TEXT NOT NULL,
    "ekatte" TEXT NOT NULL,
    "archiveFetchedAt" TIMESTAMP(3),
    "absent" BOOLEAN NOT NULL DEFAULT false,
    "parcelCount" INTEGER NOT NULL DEFAULT 0,
    "indexedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CadastreLookupSettlement_pkey" PRIMARY KEY ("id")
);

-- The lookup's read key: exact normalised identifier.
CREATE INDEX "CadastreLookupParcel_cadastralId_idx" ON "CadastreLookupParcel"("cadastralId");

-- The rebuild key: a settlement's rows are deleted and replaced together.
CREATE INDEX "CadastreLookupParcel_ekatte_idx" ON "CadastreLookupParcel"("ekatte");

-- One marker per settlement.
CREATE UNIQUE INDEX "CadastreLookupSettlement_ekatte_key" ON "CadastreLookupSettlement"("ekatte");
