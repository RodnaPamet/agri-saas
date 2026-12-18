-- #3583 (roadmap step 6) — the 12-month Sentinel-2 check on a landscape
-- feature. Additive columns; the table's RLS is unchanged.
CREATE TYPE "LandscapeSatelliteCheck" AS ENUM ('PRESENT', 'CLEARED_SUSPECT', 'TOO_SMALL', 'NO_DATA');
ALTER TABLE "LandscapeFeature"
    ADD COLUMN "satelliteCheck" "LandscapeSatelliteCheck",
    ADD COLUMN "satelliteCheckedAt" TIMESTAMP(3),
    ADD COLUMN "satelliteMonths" INTEGER;
