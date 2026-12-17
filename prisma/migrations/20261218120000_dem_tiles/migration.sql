-- Roadmap step 3 (#3521): slope per parcel from the Copernicus GLO-30
-- elevation model, held in our own database (owner 2026-12-18: Earth Engine
-- stays research-only). Needs postgis_raster, which the database image ships
-- (measured on production 2026-12-18: available, not yet created).
--
-- GLOBAL tables (no tenantId, no RLS): open data, the same for every farm.
-- Additive only — the previous image never reads them, so no inverse script.

CREATE EXTENSION IF NOT EXISTS postgis_raster;

CREATE TABLE "DemTile" (
    "id" TEXT NOT NULL,
    "tileKey" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "fileSha256" TEXT,
    "absent" BOOLEAN NOT NULL DEFAULT false,
    "pieces" INTEGER NOT NULL DEFAULT 0,
    "loadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DemTile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DemRaster" (
    "id" TEXT NOT NULL,
    "tileId" TEXT NOT NULL,
    "rast" raster,

    CONSTRAINT "DemRaster_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DemTile_tileKey_key" ON "DemTile"("tileKey");
CREATE INDEX "DemRaster_tileId_idx" ON "DemRaster"("tileId");

-- The slope read: pieces whose footprint meets the parcel's box.
CREATE INDEX "DemRaster_rast_footprint_gist" ON "DemRaster" USING GIST (ST_ConvexHull("rast"));

ALTER TABLE "DemRaster" ADD CONSTRAINT "DemRaster_tileId_fkey" FOREIGN KEY ("tileId") REFERENCES "DemTile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
