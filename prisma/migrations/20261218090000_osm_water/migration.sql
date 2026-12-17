-- Roadmap step 2 (#3521): surface water for the 5/10/50 m no-fertiliser
-- strips. The cadastre's water parcels are read from the cadastre index; this
-- holds the SECOND source, OpenStreetMap (ODbL), loaded by an operator.
--
-- GLOBAL tables (no tenantId, no RLS), like "NitrateZonePart": open data, the
-- same for every farm. Additive only — no inverse script is needed.

CREATE TABLE "OsmWaterLoad" (
    "id" TEXT NOT NULL,
    "dataAsOf" TIMESTAMP(3),
    "fileSha256" TEXT NOT NULL,
    "current" BOOLEAN NOT NULL DEFAULT false,
    "featureCount" INTEGER NOT NULL DEFAULT 0,
    "loadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OsmWaterLoad_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OsmWaterFeature" (
    "id" TEXT NOT NULL,
    "loadId" TEXT NOT NULL,
    "osmId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT,
    "geometry" geometry(Geometry, 4326),

    CONSTRAINT "OsmWaterFeature_pkey" PRIMARY KEY ("id")
);

-- At most one current load.
CREATE UNIQUE INDEX "OsmWaterLoad_one_current" ON "OsmWaterLoad"("current") WHERE "current";

CREATE INDEX "OsmWaterFeature_loadId_idx" ON "OsmWaterFeature"("loadId");

-- The strip read: features whose box comes within 50 m of a parcel's.
CREATE INDEX "OsmWaterFeature_geometry_gist" ON "OsmWaterFeature" USING GIST ("geometry");

ALTER TABLE "OsmWaterFeature" ADD CONSTRAINT "OsmWaterFeature_loadId_fkey" FOREIGN KEY ("loadId") REFERENCES "OsmWaterLoad"("id") ON DELETE CASCADE ON UPDATE CASCADE;
