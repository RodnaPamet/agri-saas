-- #3325 — the cadastre boundary OVERLAY reads КАИС OpenData now, like the
-- lookup by identifier (#3307) already does. The АГКК ArcGIS layer behind
-- `CADASTRE_PARCELS_URL` answers 403 Forbidden to every query from production
-- (measured 2026-12-03 and again 2026-12-06), and the proxy route turned that
-- into an empty 200 FeatureCollection, so the map claimed the viewport held no
-- cadastral parcels.
--
-- The overlay asks a question the lookup never had to: not "this identifier"
-- but "every parcel touching this extent". `geometry` is JSONB, so there is
-- nothing for a spatial predicate to use — hence four DERIVED columns and one
-- index over them. They are a cache of four numbers, recomputed from
-- `geometry` on every rebuild of the settlement; the outline stays the only
-- stored shape.
--
-- Additive only — a previous image reads the table without these columns and
-- writes rows whose boxes are NULL, which the overlay leaves out rather than
-- mis-drawing. So no inverse script (`deploy/rollback/`) is needed.

-- AlterTable
ALTER TABLE "CadastreLookupParcel"
    ADD COLUMN "minLon" DOUBLE PRECISION,
    ADD COLUMN "minLat" DOUBLE PRECISION,
    ADD COLUMN "maxLon" DOUBLE PRECISION,
    ADD COLUMN "maxLat" DOUBLE PRECISION;

-- Backfill the settlements already indexed, so the overlay works for them on
-- the first request rather than waiting for the 14-day archive-freshness rule
-- to rebuild them — an overlay empty for a fortnight is the defect this
-- migration is part of fixing, and an empty map is exactly what nobody
-- reports.
--
-- PostGIS computes the box here because SQL cannot walk nested JSON
-- coordinate arrays, while the runtime computes it in TypeScript
-- (`bboxOfGeometry`): the two must agree, and they do because a bbox is the
-- coordinate extrema and neither reprojects anything — `geometry` is already
-- WGS84 when it is written. `ST_*` is confined to `src/lib/db/geo.ts` in
-- application code; a migration is outside that containment, as
-- `20260613090735_ag_feature1_spray_map` already is.
--
-- `ST_GeomFromGeoJSON` RAISES on a value it cannot read, and a raise here
-- aborts the whole migration — so the backfill is a loop with a per-row
-- handler rather than one UPDATE. Every stored outline passed
-- `CadastreLookupGeometrySchema` before it was written, so no row is expected
-- to fail; the handler is there because "expected" is not a guarantee, and the
-- cost of being wrong is a deploy that cannot apply its migrations. A row that
-- fails keeps a NULL box and is left out of the overlay.
--
-- No validity filter: an envelope is the coordinate extrema, so a
-- self-intersecting ring has a perfectly good box.
DO $$
DECLARE
    r RECORD;
    env geometry;
BEGIN
    FOR r IN SELECT "id", "geometry" FROM "CadastreLookupParcel" WHERE "geometry" IS NOT NULL LOOP
        BEGIN
            env := ST_Envelope(ST_GeomFromGeoJSON(r."geometry"::text));
        EXCEPTION WHEN others THEN
            CONTINUE;
        END;
        UPDATE "CadastreLookupParcel" SET
            "minLon" = ST_XMin(env),
            "minLat" = ST_YMin(env),
            "maxLon" = ST_XMax(env),
            "maxLat" = ST_YMax(env)
        WHERE "id" = r."id";
    END LOOP;
END $$;

-- The overlay's read key — see the schema comment on `@@index([ekatte, minLon, maxLon])`.
CREATE INDEX "CadastreLookupParcel_ekatte_minLon_maxLon_idx"
    ON "CadastreLookupParcel"("ekatte", "minLon", "maxLon");
