/**
 * Geo / PostGIS helpers — the ONLY place raw `ST_*` SQL is allowed.
 *
 * `Parcel.geometry` is a Prisma `Unsupported("geometry(MultiPolygon,
 * 4326)")` column: the Prisma client cannot read or write it through
 * the normal API, so all geometry I/O goes through the `Prisma.sql`
 * fragments built here and is run via `$executeRaw` / `$queryRaw` in
 * the parcel repository.
 *
 * A guardrail (geo-raw-sql-containment) asserts that `ST_` only appears
 * in this file, so the spatial surface stays auditable.
 */
import { Prisma } from '@prisma/client';
import type { Geometry, Polygon, MultiPolygon, LineString } from 'geojson';

/**
 * SQL fragment that converts a GeoJSON geometry (passed as a JSON
 * string parameter) into a PostGIS `geometry(MultiPolygon, 4326)`:
 * parse → coerce to MultiPolygon → stamp SRID 4326. Use inside an
 * INSERT/UPDATE, e.g. `Prisma.sql\`... SET "geometry" = ${geometrySql(g)}\``.
 */
export function geometrySql(geometry: Polygon | MultiPolygon): Prisma.Sql {
    const json = JSON.stringify(geometry);
    return Prisma.sql`ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(${json}), 4326))`;
}

/**
 * Like `geometrySql`, but REPAIRS the geometry before it lands:
 * `ST_MakeValid` resolves self-intersections / ring problems, then
 * `ST_CollectionExtract(..., 3)` keeps only the POLYGON components (a
 * bowtie repair can yield a GEOMETRYCOLLECTION), and `ST_Multi` normalises
 * back to the column's MultiPolygon type. The server's last line of
 * defence: even if a not-quite-valid geometry slips past the usecase
 * `ST_IsValid` gate, the persisted value is topologically valid, so
 * `ST_Area` (and therefore `areaHa`) is always meaningful — never a
 * garbage value from a self-intersecting polygon. Idempotent on an
 * already-valid geometry. Lives here so `ST_*` stays contained in geo.ts.
 */
export function repairedGeometrySql(geometry: Polygon | MultiPolygon): Prisma.Sql {
    const json = JSON.stringify(geometry);
    return Prisma.sql`ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${json}), 4326)), 3))`;
}

/**
 * Like `repairedGeometrySql`, but REPROJECTS from a non-WGS84 source SRID to
 * 4326 BEFORE repairing — the Bulgarian КАИС / КВС / КККР cadastre ingest path
 * (EPSG:7801 BGS2005/CCS2005 Lambert, or EPSG:32635 UTM 35N). Order is
 * deliberate: `ST_SetSRID` stamps the source SRID onto the raw GeoJSON
 * (whose coordinates are the source CRS's metres), `ST_Transform(..., 4326)`
 * reprojects to WGS84 FIRST, THEN `ST_MakeValid` repairs — reprojecting a
 * repaired-in-metres geometry could reintroduce topology error near the
 * projection's edges, so repair happens in the final 4326 frame. Keeps the
 * column's MultiPolygon/4326 invariant identical to `repairedGeometrySql`, so
 * a reprojected parcel is byte-shaped like a native-WGS84 one and `areaHa`
 * (via `areaHectaresNonNullSql`) stays meaningful.
 *
 * `sourceSrid` is a trusted, validated integer from the parser's supported
 * set (never user input); it is inlined via `Prisma.raw` so the SRID reaches
 * PostGIS as an integer literal rather than a typed bind parameter.
 */
export function reprojectedGeometrySql(
    geometry: Polygon | MultiPolygon,
    sourceSrid: number,
): Prisma.Sql {
    if (!Number.isInteger(sourceSrid) || sourceSrid <= 0) {
        throw new Error(`reprojectedGeometrySql: sourceSrid must be a positive integer, got ${sourceSrid}`);
    }
    const json = JSON.stringify(geometry);
    const srid = Prisma.raw(String(sourceSrid));
    return Prisma.sql`ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(${json}), ${srid}), 4326)), 3))`;
}

/**
 * Part A (PR2) — the canonical reproject-then-repair fragment for the cadastre
 * write path: `ST_Transform(ST_SetSRID(geom, srid), 4326)` INNERMOST, then
 * `ST_MakeValid → ST_CollectionExtract(...,3) → ST_Multi`. Identical pipeline
 * to `reprojectedGeometrySql` (which it delegates to) — this is the name the
 * Part A probe path uses to make the "reproject FIRST, repair in the 4326
 * frame" intent explicit at the call site (`ParcelRepository`). `sourceSrid`
 * is a trusted validated integer (7801 / 32635 from the parser's supported set
 * or the PostGIS probe) inlined as an integer literal, never user input.
 */
export function reprojectedRepairedGeometrySql(
    geometry: Polygon | MultiPolygon,
    sourceSrid: number,
): Prisma.Sql {
    return reprojectedGeometrySql(geometry, sourceSrid);
}

/**
 * WGS84 GeoJSON for a BATCH of parsed cadastre geometries, without writing
 * them anywhere — the cadastre lookup's index build (#3307).
 *
 * Each geometry goes through EXACTLY the fragment the parcel write path uses:
 * `reprojectedRepairedGeometrySql` when the archive's CRS is known (КС2005 /
 * UTM 35N → 4326, then repair), `repairedGeometrySql` when it is already WGS84.
 * Composed from those two rather than restated, so the lookup's outline and an
 * imported parcel's outline cannot be produced by two pipelines that drift.
 *
 * One row per input, `"i"` its position in `geometries`. `"geojson"` is NULL
 * when PostGIS produced nothing (a degenerate ring), and the caller treats that
 * as an unusable outline. `maxDecimalDigits` 7 is about 1 cm — far finer than a
 * cadastral survey, and it keeps a stored outline a fraction of PostGIS's
 * default 9-digit text.
 *
 * Every geometry rides as a bound parameter; the SRID and the digit count are
 * validated integers inlined as literals, the same rule as the fragments it
 * composes.
 */
export function wgs84GeoJsonBatchSql(
    geometries: ReadonlyArray<Polygon | MultiPolygon>,
    sourceSrid?: number,
    maxDecimalDigits = 7,
): Prisma.Sql {
    if (geometries.length === 0) {
        throw new Error('wgs84GeoJsonBatchSql: no geometries');
    }
    if (!Number.isInteger(maxDecimalDigits) || maxDecimalDigits < 0 || maxDecimalDigits > 15) {
        throw new Error(`wgs84GeoJsonBatchSql: maxDecimalDigits must be an integer 0-15, got ${maxDecimalDigits}`);
    }
    const digits = Prisma.raw(String(maxDecimalDigits));
    const rows = geometries.map((geometry, i) => {
        const geom =
            sourceSrid === undefined
                ? repairedGeometrySql(geometry)
                : reprojectedRepairedGeometrySql(geometry, sourceSrid);
        return Prisma.sql`(${Prisma.raw(String(i))}, ST_AsGeoJSON(${geom}, ${digits}))`;
    });
    return Prisma.sql`SELECT v."i" AS "i", v."geojson" AS "geojson" FROM (VALUES ${Prisma.join(rows)}) AS v("i", "geojson")`;
}

/**
 * Part A (PR2) — CANDIDATE-SRID PROBE. Given a sample of raw source-CRS
 * geometries (their coordinates are projected metres, SRID not yet stamped) and
 * a list of candidate SRIDs, transform the WHOLE sample from EACH candidate to
 * WGS84 in ONE round-trip and return each candidate's resulting bounding box
 * (`xmin/ymin/xmax/ymax` = west/south/east/north). The caller
 * (`ParcelRepository.probeSourceSrid`) picks the candidate whose transformed
 * bounds land inside Bulgaria's WGS84 envelope — disambiguating 7801 vs 32635
 * by REPROJECTED position, never by raw metre magnitude (the two overlap over
 * Bulgaria). One row per candidate; a candidate whose transform yields no
 * extent comes back with NULL corners (caller treats that as "no match").
 *
 * `srids` are trusted, validated integers (the parser's supported set) inlined
 * as integer literals via `Prisma.raw`; the geometries ride as bound `text`
 * parameters through `ST_GeomFromGeoJSON`. Lives here so every `ST_*` stays
 * contained in geo.ts.
 */
export function probeCandidateSridSql(
    geometries: ReadonlyArray<Polygon | MultiPolygon>,
    srids: readonly number[],
): Prisma.Sql {
    for (const s of srids) {
        if (!Number.isInteger(s) || s <= 0) {
            throw new Error(`probeCandidateSridSql: srid must be a positive integer, got ${s}`);
        }
    }
    const geomRows = geometries.map((g) => Prisma.sql`(${JSON.stringify(g)}::text)`);
    const sridRows = srids.map((s) => Prisma.sql`(${Prisma.raw(String(s))}::int)`);
    return Prisma.sql`
        SELECT c."srid" AS "srid",
               ST_XMin(e.ext) AS "xmin", ST_YMin(e.ext) AS "ymin",
               ST_XMax(e.ext) AS "xmax", ST_YMax(e.ext) AS "ymax"
        FROM (VALUES ${Prisma.join(sridRows)}) AS c("srid")
        CROSS JOIN LATERAL (
            SELECT ST_Extent(
                ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(g."geojson"), c."srid"), 4326)
            ) AS ext
            FROM (VALUES ${Prisma.join(geomRows)}) AS g("geojson")
        ) AS e`;
}

/**
 * SQL fragment computing the area of a geometry column in hectares,
 * using the geography cast for an accurate on-the-ellipsoid area
 * (m²) divided by 10,000. Returns NULL-safe NUMERIC.
 */
export function areaHectaresSql(column: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ROUND((ST_Area(${column}::geography) / 10000.0)::numeric, 4)`;
}

/**
 * Like `areaHectaresSql`, but `COALESCE`d to 0 so a parcel that HAS a
 * geometry can never carry a NULL `areaHa` (a degenerate `ST_MakeValid`
 * result — e.g. a drawn line collapsing to an empty polygon — yields
 * area 0, not NULL). Use on every parcel write so `areaHa` is a hard
 * invariant: geometry present ⇒ areaHa present.
 */
export function areaHectaresNonNullSql(column: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`COALESCE(ROUND((ST_Area(${column}::geography) / 10000.0)::numeric, 4), 0)`;
}

/**
 * Repair an EXISTING geometry COLUMN in place (the backfill / repair
 * path): `ST_MakeValid` → keep polygons → `ST_Multi`. The column-input
 * twin of `repairedGeometrySql` (which takes GeoJSON). Idempotent on an
 * already-valid geometry. Lives here so `ST_*` stays contained in geo.ts.
 */
export function repairedGeometryColumnSql(column: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ST_Multi(ST_CollectionExtract(ST_MakeValid(${column}), 3))`;
}

/**
 * SQL boolean: is an existing geometry COLUMN topologically valid? The
 * column-input twin of `isValidGeometrySql`. Used by the backfill to
 * flag (and then repair) stored parcels. Lives here so `ST_*` stays
 * contained in geo.ts.
 */
export function isValidGeometryColumnSql(column: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ST_IsValid(${column})`;
}

/**
 * Longitude of a representative interior point of a geometry.
 *
 * `ST_PointOnSurface`, deliberately NOT `ST_Centroid`. A centroid is the
 * average of the shape and can land OUTSIDE it: an L-shaped or crescent
 * parcel, or a MultiPolygon split by a road, puts its centroid in the
 * gap — which on a map is a marker sitting in the neighbour's field.
 * `ST_PointOnSurface` is guaranteed to lie on the geometry, which is
 * what "where is this parcel" has to mean.
 *
 * Costs slightly more than a centroid; irrelevant at one row per parcel
 * and worth it to never point at the wrong field.
 */
export function pointOnSurfaceLonSql(column: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ST_X(ST_PointOnSurface(${column}))`;
}

/** Latitude counterpart of `pointOnSurfaceLonSql`. See that docblock. */
export function pointOnSurfaceLatSql(column: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ST_Y(ST_PointOnSurface(${column}))`;
}

/** SQL fragment serializing a geometry column back to GeoJSON text. */
export function asGeoJsonSql(column: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ST_AsGeoJSON(${column})`;
}

/**
 * SQL fragment serializing a geometry column to SIMPLIFIED GeoJSON text —
 * `ST_AsGeoJSON(ST_Simplify(col, tolerance))`. Tolerance is in degrees
 * (the column SRID is WGS84/4326): 0.0001° ≈ 11 m at the equator. Used on
 * the export/display read path so a 50-field location ships a fraction of
 * the vertices; the exact geometry is still used for sketch/edit and for
 * area (`ST_Area`). `preserveCollapsed` is left default (collapsed slivers
 * drop out) — acceptable for display, never used for persisted area.
 */
/**
 * Like `simplifiedGeoJsonSql`, but a geometry that COLLAPSES at the display
 * tolerance falls back to its exact serialization instead of becoming null.
 *
 * `ST_Simplify` is called without `preserveCollapsed`, so a polygon whose every
 * vertex is removed comes back **NULL** — and null on a geometry field already
 * means something else entirely: "this parcel has no outline". A client that
 * renders null as «няма очертания» would then tell a farmer their field is
 * undrawn when the truth is that it is smaller than ~11 m across, which is a
 * wrong statement about their own land rather than a missing feature.
 *
 * `COALESCE` to the exact geometry is the cheap resolution: the only rows that
 * take the fallback are the ones that collapsed, i.e. the smallest geometries
 * in the table, so exactness costs almost nothing precisely where it is needed.
 * A NULL column still yields NULL through both arms, which preserves the real
 * meaning of null.
 *
 * Use this on any read whose null a client interprets. Use
 * `simplifiedGeoJsonSql` where null and collapsed are equivalent to the caller.
 */
export function displayGeoJsonSql(column: Prisma.Sql, toleranceDegrees = 0.0001): Prisma.Sql {
    return Prisma.sql`COALESCE(ST_AsGeoJSON(ST_Simplify(${column}, ${toleranceDegrees})), ST_AsGeoJSON(${column}))`;
}

export function simplifiedGeoJsonSql(column: Prisma.Sql, toleranceDegrees = 0.0001): Prisma.Sql {
    return Prisma.sql`ST_AsGeoJSON(ST_Simplify(${column}, ${toleranceDegrees}))`;
}

/**
 * SQL fragment yielding a geometry's centroid as WGS84 lon/lon, aliased
 * `lon` and `lat` — `ST_X(ST_Centroid(col))` / `ST_Y(ST_Centroid(col))`.
 * The column SRID is 4326, so the centroid's X is longitude and Y is
 * latitude directly (no reprojection). `ST_Centroid` returns a POINT even
 * for a MultiPolygon; on a NULL geometry both coordinates come back NULL,
 * which the soil-fetch caller treats as "no centroid, skip" (never throws).
 * Lives here so every `ST_*` call stays inside geo.ts (the containment
 * guard). Select as: `SELECT ${centroidLonLatSql(col('geometry'))} FROM …`.
 */
export function centroidLonLatSql(column: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ST_X(ST_Centroid(${column})) AS "lon", ST_Y(ST_Centroid(${column})) AS "lat"`;
}

/**
 * SQL fragments for the `SoilSample` grid cell (integer milli-degrees) of a
 * geometry column's centroid: `latE3` / `lonE3` = round(deg × 1000). Uses
 * `floor(x + 0.5)` so it matches the soil-fetch job's JS `toE3` (Math.round)
 * for Bulgaria's positive lon/lat — read-time soil hydration must land in the
 * SAME cell the job keys on. Compare as `${cell.latE3}` / `${cell.lonE3}`.
 */
export function soilGridCellSql(column: Prisma.Sql): { latE3: Prisma.Sql; lonE3: Prisma.Sql } {
    return {
        latE3: Prisma.sql`floor(ST_Y(ST_Centroid(${column})) * 1000 + 0.5)::int`,
        lonE3: Prisma.sql`floor(ST_X(ST_Centroid(${column})) * 1000 + 0.5)::int`,
    };
}

/**
 * Full query: a Mapbox Vector Tile (MVT) for the z/x/y tile covering a
 * location's parcels. The geometry is reprojected to Web Mercator (3857),
 * clipped to the tile envelope, and quantised to a 4096-unit extent by
 * `ST_AsMVTGeom`; `ST_AsMVT` aggregates the rows into a single `bytea`
 * (the protobuf tile). The MVT layer is named `parcels` — the map's
 * vector source-layer must match.
 *
 * Tenant- AND location-scoped in the WHERE, so a tile can never leak a
 * sibling tenant's or another field's parcels. The intersection filter is
 * evaluated in 3857 (same as the tile envelope) so the GiST index on the
 * geometry is usable after the reprojection is inlined. Run via
 * `$queryRaw`; one row, `mvt` is NULL when no parcel touches the tile (the
 * caller maps that to an empty tile). Lives here so `ST_*` stays in geo.ts.
 */
export function mvtTileSql(z: number, x: number, y: number, locationId: string, tenantId: string): Prisma.Sql {
    return Prisma.sql`
        SELECT ST_AsMVT(q, 'parcels', 4096, 'geom') AS "mvt"
        FROM (
            SELECT
                "id",
                "name",
                ST_AsMVTGeom(
                    ST_Transform("geometry", 3857),
                    ST_TileEnvelope(${z}::int, ${x}::int, ${y}::int),
                    4096, 64, true
                ) AS "geom"
            FROM "Parcel"
            WHERE "locationId" = ${locationId}
              AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL
              AND "geometry" IS NOT NULL
              AND ST_Transform("geometry", 3857) && ST_TileEnvelope(${z}::int, ${x}::int, ${y}::int)
        ) AS q
        WHERE q."geom" IS NOT NULL`;
}

/** Bare column reference helper (keeps quoting in one place). */
export function col(name: string): Prisma.Sql {
    return Prisma.raw(`"${name}"`);
}

/**
 * SQL fragment evaluating to `true` when the GeoJSON geometry is
 * topologically valid (no self-intersections, properly-closed rings).
 * `ST_GeomFromGeoJSON` accepts self-intersecting polygons that then
 * produce a meaningless `ST_Area`, so hand-drawn parcels are validated
 * with this before they're persisted.
 */
export function isValidGeometrySql(geometry: Polygon | MultiPolygon): Prisma.Sql {
    return Prisma.sql`ST_IsValid(${geometrySql(geometry)})`;
}

/**
 * Full query: of the supplied GeoJSON geometries, return the 0-based
 * indices (column `idx`) of those that are NOT topologically valid —
 * self-intersecting rings, malformed polygons, etc. The geometries are
 * passed as an unnested `VALUES` list so a bulk parcel-import's validity
 * check is ONE round-trip, never an N+1 loop of per-parcel `ST_IsValid`.
 *
 * Mirrors `geometrySql`'s construction
 * (`ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(...), 4326))`) so a geometry
 * that passes here is byte-identical to the one `addParcelsForLocation`
 * persists. Run via `$queryRaw`; the caller maps each `idx` back to its
 * parcel. Lives here so the `ST_*` stays contained in geo.ts.
 *
 * NOTE: `ST_GeomFromGeoJSON` *throws* (aborting the whole statement) on
 * structurally-malformed JSON rather than returning an invalid geometry.
 * The spatial parser only ever produces well-formed MultiPolygon
 * structures, so the realistic failure here is topological (caught by
 * `ST_IsValid`); the caller treats a thrown statement as "import
 * contains malformed geometry" and fails closed.
 */
export function invalidGeometryIndicesSql(
    geometries: ReadonlyArray<Polygon | MultiPolygon>,
): Prisma.Sql {
    const rows = geometries.map(
        (g, i) => Prisma.sql`(${i}::int, ${JSON.stringify(g)}::text)`,
    );
    return Prisma.sql`
        SELECT t."idx" AS "idx"
        FROM (VALUES ${Prisma.join(rows)}) AS t("idx", "geojson")
        WHERE NOT ST_IsValid(
            ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(t."geojson"), 4326))
        )`;
}

/**
 * Full query computing the WGS84 bounding box of all non-deleted parcels
 * of a location, as four corners (xmin/ymin/xmax/ymax = west/south/east/
 * north). Returns no row (or NULL corners) when the location has no
 * parcels with geometry. Run via `$queryRaw`; the caller maps the row to
 * `[w, s, e, n]`. Lives here so the `ST_*` stays contained in geo.ts.
 */
export function locationParcelBoundsSql(locationId: string, tenantId: string): Prisma.Sql {
    return Prisma.sql`
        SELECT ST_XMin(ext) AS "xmin", ST_YMin(ext) AS "ymin",
               ST_XMax(ext) AS "xmax", ST_YMax(ext) AS "ymax"
        FROM (
            SELECT ST_Extent("geometry") AS ext
            FROM "Parcel"
            WHERE "locationId" = ${locationId}
              AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL
        ) s
        WHERE ext IS NOT NULL`;
}

/**
 * The ЕКАТТЕ settlement codes of the tenant's OWN parcels that intersect a
 * lon/lat viewport — the cadastre overlay's authorisation gate (#3325).
 *
 * The overlay draws official КККР boundaries from КАИС OpenData, which is
 * indexed per SETTLEMENT by a background job: 1 845 parcels and a 9.5 MB
 * attribute table for one small village. So "which settlement does this
 * viewport belong to" has to be answered before anything can be indexed, and
 * Bulgaria's ЕКАТТЕ boundaries are not in this repository — there is no
 * nationwide point-in-polygon to run.
 *
 * This answers the question the product actually asks: the settlements the farm
 * HAS A FIELD IN, on the part of the map being looked at. That makes it the
 * gate as well as the resolution — a caller cannot name a settlement, so no
 * sequence of viewports makes this deployment index arbitrary parts of the
 * country on the portal's behalf. The cost is a stated limit: pan to a region
 * where the farm has no parcel and the overlay has no coverage to offer, which
 * the route reports as its own state rather than as an empty answer.
 *
 * **It returns the parcel KEYS, not a settlement, since #3422.** It used to
 * `SELECT DISTINCT "ekatte" … WHERE "ekatte" IS NOT NULL`, and measured on
 * production the day the overlay shipped, EVERY parcel on the one farm that
 * has numbered fields stores `ekatte` NULL — so the overlay answered «no
 * coverage» for every viewport, honestly and uselessly. Those fields are NAMED
 * after their settlement and масив («20688.13», «15655-19»), which is what
 * `fieldSettlement` (#3424) reads, so the derivation is shared with the
 * per-field имоти list rather than spelled twice.
 *
 * `&&` is the bbox-overlap operator, so `Parcel_geometry_gist` serves it.
 * `deletedAt IS NULL` so a removed field stops pulling its settlement in. The
 * caller binds the tenant — this is a global-client raw read and the
 * `tenantId` equality is what scopes it, exactly as `locationParcelBoundsSql`
 * above does.
 */
export function tenantParcelKeysInViewportSql(
    tenantId: string,
    bbox: readonly [number, number, number, number],
    limit: number,
): Prisma.Sql {
    const [west, south, east, north] = bbox;
    return Prisma.sql`
        SELECT "ekatte", "cadastralId", "name"
        FROM "Parcel"
        WHERE "tenantId" = ${tenantId}
          AND "deletedAt" IS NULL
          AND "geometry" && ST_MakeEnvelope(${west}, ${south}, ${east}, ${north}, 4326)
        ORDER BY "name" ASC
        LIMIT ${limit}`;
}

/**
 * One of the tenant's parcels, by id within its block, as the field-имоти
 * read needs it (#3424): what names its settlement, and whether it has an
 * outline to intersect. Tenant- AND location-scoped by equality, as
 * `unionParcelsGeoJsonSql` is; at most one row.
 */
export function fieldParcelKeySql(tenantId: string, locationId: string, parcelId: string): Prisma.Sql {
    return Prisma.sql`
        SELECT "ekatte", "cadastralId", "name", ("geometry" IS NOT NULL) AS "hasGeometry"
        FROM "Parcel"
        WHERE "id" = ${parcelId}
          AND "locationId" = ${locationId}
          AND "tenantId" = ${tenantId}
          AND "deletedAt" IS NULL
        LIMIT 1`;
}

/**
 * The КАИС имоти inside one of the tenant's parcels (#3424): every indexed
 * cadastre parcel of `ekatte` whose box meets the field's, kept when at
 * least `minShare` of ITS OWN area lies inside the field.
 *
 * WHY A SHARE OF THE ИМОТ, NOT OF THE FIELD. A farm's field is often a whole
 * масив or more — measured 2026-12-07, «20688.13» is all 118 имоти of масив
 * 13 — so no one имот is a large share of the field, while a neighbour's
 * имот that only grazes the edge is a tiny share of itself. Half of the
 * имот inside is "this имот is in the field"; a sliver along a digitised
 * boundary is not.
 *
 * The box test (`minLon`…`maxLat`, the derived columns `CadastreLookupParcel`
 * carries since #3325) narrows to the field's neighbourhood on the
 * `[ekatte, minLon, maxLon]` index before any outline is parsed; the exact
 * test is then PostGIS's. The tenant binds through the `Parcel` equality, as
 * every raw read here does; the cadastre table is global.
 */
export function fieldCadastreParcelsSql(
    tenantId: string,
    locationId: string,
    parcelId: string,
    ekatte: string,
    minShare: number,
    limit: number,
): Prisma.Sql {
    return Prisma.sql`
        WITH field AS (
            SELECT "geometry" AS g,
                   ST_XMin("geometry") AS x0, ST_XMax("geometry") AS x1,
                   ST_YMin("geometry") AS y0, ST_YMax("geometry") AS y1
            FROM "Parcel"
            WHERE "id" = ${parcelId}
              AND "locationId" = ${locationId}
              AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL
              AND "geometry" IS NOT NULL
        ),
        near AS (
            SELECT c."cadastralId", c."geometry", c."nusetype",
                   ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(c."geometry"::text), 4326)) AS cg,
                   f.g
            FROM "CadastreLookupParcel" c, field f
            WHERE c."ekatte" = ${ekatte}
              AND c."geometry" IS NOT NULL
              AND c."maxLon" >= f.x0 AND c."minLon" <= f.x1
              AND c."maxLat" >= f.y0 AND c."minLat" <= f.y1
        )
        SELECT "cadastralId", "geometry", "nusetype"
        FROM near
        WHERE ST_Intersects(g, cg)
          AND ST_Area(ST_Intersection(g, cg)::geography)
              >= ${minShare} * NULLIF(ST_Area(cg::geography), 0)
        LIMIT ${limit}`;
}

/**
 * The КАИС имоти inside an OUTLINE the caller supplies — a МЗХ physical block
 * (ФБ) on the orthophoto map, the farm's or a neighbour's (#3459). The same
 * rule as `fieldCadastreParcelsSql`: an имот is inside when at least
 * `minShare` of ITS OWN area lies within the outline. Global data only — the
 * outline is public (МЗХ's) and so is the cadastre — so no tenant binds here.
 *
 * `outline` goes in as a bound GeoJSON string, never interpolated.
 */
export function cadastreParcelsInsideOutlineSql(
    outline: Polygon | MultiPolygon,
    ekattes: readonly string[],
    minShare: number,
    limit: number,
): Prisma.Sql {
    const json = JSON.stringify(outline);
    return Prisma.sql`
        WITH shape AS (
            SELECT g, ST_XMin(g) AS x0, ST_XMax(g) AS x1, ST_YMin(g) AS y0, ST_YMax(g) AS y1
            FROM (SELECT ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${json}), 4326)) AS g) s
        ),
        near AS (
            SELECT c."cadastralId", c."ekatte", c."geometry", c."nusetype",
                   ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(c."geometry"::text), 4326)) AS cg,
                   shape.g
            FROM "CadastreLookupParcel" c, shape
            WHERE c."ekatte" IN (${Prisma.join([...ekattes])})
              AND c."geometry" IS NOT NULL
              AND c."maxLon" >= shape.x0 AND c."minLon" <= shape.x1
              AND c."maxLat" >= shape.y0 AND c."minLat" <= shape.y1
        )
        SELECT "cadastralId", "ekatte", "geometry", "nusetype"
        FROM near
        WHERE ST_Intersects(g, cg)
          AND ST_Area(ST_Intersection(g, cg)::geography)
              >= ${minShare} * NULLIF(ST_Area(cg::geography), 0)
        LIMIT ${limit}`;
}

/**
 * The settlements ALREADY INDEXED whose parcels' boxes meet `bbox` (#3459).
 *
 * A ФБ's number names a settlement, and it is not always the cadastre's: the
 * farm field «15655-3» lies in ФБ 24236-608 while its имоти are settlement
 * 15655 (measured 2026-12-07). Bulgaria's ЕКАТТЕ boundaries are not in this
 * repository, so the only other answer to "which settlement is this" is the
 * index itself. Reads the derived box columns only; bounded by `limit`.
 */
export function indexedSettlementsMeetingBboxSql(
    bbox: readonly [number, number, number, number],
    limit: number,
): Prisma.Sql {
    const [west, south, east, north] = bbox;
    return Prisma.sql`
        SELECT DISTINCT "ekatte"
        FROM "CadastreLookupParcel"
        WHERE "maxLon" >= ${west} AND "minLon" <= ${east}
          AND "maxLat" >= ${south} AND "minLat" <= ${north}
        ORDER BY "ekatte" ASC
        LIMIT ${limit}`;
}

/**
 * SQL fragment converting a GeoJSON LineString (the split "blade") into a
 * PostGIS `geometry(LineString, 4326)`. Used as the second argument to
 * `ST_Split` in `splitParcelGeoJsonSql`.
 */
export function lineSql(line: LineString): Prisma.Sql {
    const json = JSON.stringify(line);
    return Prisma.sql`ST_SetSRID(ST_GeomFromGeoJSON(${json}), 4326)`;
}

/**
 * Full query: the geometric UNION of the named parcels, returned as a
 * single GeoJSON MultiPolygon string (column `geojson`). Tenant- AND
 * location-scoped — only non-deleted parcels of `locationId` belonging to
 * `tenantId` are unioned, so a caller can never merge across a tenant or
 * field boundary. Run via `$queryRaw`; one row, `geojson` NULL when no
 * matching parcel has geometry.
 */
export function unionParcelsGeoJsonSql(
    locationId: string,
    tenantId: string,
    parcelIds: string[],
): Prisma.Sql {
    return Prisma.sql`
        SELECT ST_AsGeoJSON(ST_Multi(ST_Union("geometry"))) AS "geojson"
        FROM "Parcel"
        WHERE "id" IN (${Prisma.join(parcelIds)})
          AND "locationId" = ${locationId}
          AND "tenantId" = ${tenantId}
          AND "deletedAt" IS NULL
          AND "geometry" IS NOT NULL`;
}

/**
 * Full query: SPLIT a parcel's geometry along a LineString blade, dumping
 * the resulting pieces to one GeoJSON polygon per row (column `geojson`).
 * `ST_Split` returns a collection; `ST_Dump` expands it; the outer filter
 * keeps only polygonal pieces (the blade itself can surface otherwise).
 * Tenant-scoped on the source parcel. When the blade does not fully cross
 * the parcel, `ST_Split` yields a single piece — the caller treats
 * `< 2 rows` as "the cut didn't divide the parcel".
 */
export function splitParcelGeoJsonSql(
    parcelId: string,
    tenantId: string,
    line: LineString,
): Prisma.Sql {
    return Prisma.sql`
        SELECT ST_AsGeoJSON((d).geom) AS "geojson"
        FROM (
            SELECT (ST_Dump(ST_Split("geometry", ${lineSql(line)}))).*
            FROM "Parcel"
            WHERE "id" = ${parcelId}
              AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL
              AND "geometry" IS NOT NULL
        ) d
        WHERE ST_GeometryType((d).geom) IN ('ST_Polygon', 'ST_MultiPolygon')`;
}

/** Parse a GeoJSON string returned by `ST_AsGeoJSON` back into a typed geometry. */
export function parseGeometry(geojson: string | null): Geometry | null {
    if (!geojson) return null;
    try {
        return JSON.parse(geojson) as Geometry;
    } catch {
        return null;
    }
}

// ─── Geometry matching (spatial re-import) ────────────────────────────

/**
 * Intersection-over-union between a stored geometry column and a candidate.
 *
 * `area(A ∩ B) / area(A ∪ B)` — 1.0 for identical shapes, 0 for disjoint ones.
 * NULL when the union has no area (both empty), which the caller treats as "no
 * match" rather than as a division failure.
 *
 * ── why computing this in EPSG:4326 is correct ──
 *
 * These are degrees, and a degree of longitude is shorter than a degree of
 * latitude by cos(latitude), so the areas here are NOT square metres. That does
 * not matter: the distortion is an affine scaling applied to the intersection
 * and the union ALIKE, and IoU is invariant under affine transformation. The
 * ratio is exactly what it would be in a metric CRS, without a reprojection per
 * comparison.
 *
 * ── the threshold this feeds, and what it is calibrated against ──
 *
 * 0.90, ruled by the owner on measured evidence rather than chosen. Measured on
 * real Bulgarian field shapes in production (EPSG:32635), IoU against the same
 * shape after a re-export:
 *
 *     simplify 0.5m   0.9992–1.0000      buffer ±1m      0.9704–0.9919
 *     simplify 5m     0.9679–1.0000      buffer +5m      0.8681–0.9604
 *     snap to 1m grid 0.9947–0.9982
 *
 * So format noise — a different export tool, a CRS round trip, reduced
 * precision — never drops a true pair below 0.96, while a 5 m re-draw does.
 *
 * **The threshold binds on the SMALLEST field a farm has, not the average
 * one.** A fixed boundary shift is a larger fraction of a small parcel's area:
 * the 2 ha parcel scored 0.868 under a 5 m buffer where the 70 ha parcel scored
 * 0.960. Anyone re-tuning this on a large-field tenant will conclude it can be
 * raised, and will be wrong about every smallholding.
 *
 * Distinct neighbouring fields measured 0.0000 — they abut, they do not
 * overlap — so the separation is enormous and the threshold is NOT a sensitive
 * detection parameter. What it actually decides is a product question: how much
 * deliberate re-drawing still counts as the same field and inherits its history.
 */
export function iouAgainstColumnSql(column: Prisma.Sql, candidate: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ST_Area(ST_Intersection(${column}, ${candidate}))
        / NULLIF(ST_Area(ST_Union(${column}, ${candidate})), 0)`;
}

/**
 * Cheap index-backed prefilter for {@link iouAgainstColumnSql}.
 *
 * `ST_Intersects` uses the GiST index; the IoU itself cannot. Without this the
 * match query computes an intersection against every parcel in the location
 * rather than against the handful that overlap at all.
 */
export function intersectsColumnSql(column: Prisma.Sql, candidate: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`ST_Intersects(${column}, ${candidate})`;
}

/**
 * The worked-parcel matcher — #2948 stage 4.
 *
 * Lives HERE and not in the job, because this file is the only place raw
 * `ST_*` is allowed and `geo-raw-sql-containment` enforces it. The reason is
 * in that guard's own words: the spatial surface stays auditable. A whole
 * statement rather than a column fragment is a departure from this file's
 * other exports, and it is the honest shape — the query IS geometry from its
 * first CTE to its last, and splitting it into fragments the job reassembles
 * would put the geometry back in the job while satisfying the letter of the
 * rule.
 *
 * ## The projection is the part that silently lies
 *
 * SRID 4326 is DEGREES. A length or a buffer computed on it comes back in
 * degrees — a number that looks like metres and is not, and whose error is
 * not even uniform: at 43°N a degree of longitude is about 81 km against
 * 111 km for latitude. Bulgaria is UTM zone 35N, so every distance here goes
 * through EPSG:32635 first.
 *
 * `MachinePosition` stores `lat`/`lon` as decimals rather than a geometry
 * column, so points are built with `ST_MakePoint(lon, lat)` — in THAT order,
 * which every PostGIS signature takes and which is the reverse of how the
 * columns read.
 *
 * ## What the CTEs do, inside-out
 *
 *   filtered  the day's positions that could be work at all
 *   hits      those falling inside some parcel, flagged by whether they are
 *             also inside the parcel shrunk by `inwardBufferM`
 *   marked    a 1 wherever a gap longer than `runGapMinutes` ends a run
 *   runs      a running sum of those marks, giving each run an id
 *   per_run   one row per (parcel, run): its span and its point counts
 *   kept      runs lasting at least `minRunMinutes`
 *
 * Minutes are summed PER RUN and then across runs, so a machine that left a
 * field and came back is not credited with the gap between.
 *
 * ## The thresholds are the caller's, deliberately
 *
 * Ignition, the speed band, the run length and the buffer are policy rather
 * than geometry — #2948 says plainly that all of them want calibration
 * against one real day — so they arrive as arguments and the job owns their
 * values and their version string. What belongs here is only the geometry.
 *
 * ## No backticks inside the template literal below
 *
 * It is a `Prisma.sql` tagged template, so one backtick in a comment closes
 * the string and turns the next token into a tagged-template call. That cost
 * two debugging rounds while this query lived in the job: first
 * 'SIMULATED is not a function', then four TS1005 syntax errors. Neither
 * failed a test — both made the suite fail to COMPILE, which reports
 * "Tests: 0 total". `machine-worked-derivation` asserts their absence.
 */
export function workedParcelMatchesSql(args: {
    tenantId: string;
    assetId: string;
    dayStart: Date;
    dayEnd: Date;
    /** Allowed `MachinePositionSource` values — an ALLOWLIST, never a denylist. */
    sources: readonly string[];
    minSpeedKph: number;
    maxSpeedKph: number;
    runGapMinutes: number;
    minRunMinutes: number;
    inwardBufferM: number;
}): Prisma.Sql {
    return Prisma.sql`
        WITH filtered AS (
            SELECT p."recordedAt",
                   ST_SetSRID(ST_MakePoint(p."lon"::float8, p."lat"::float8), 4326) AS geom
            FROM "MachinePosition" p
            WHERE p."tenantId" = ${args.tenantId}
              AND p."assetId" = ${args.assetId}
              AND p."recordedAt" >= ${args.dayStart}
              AND p."recordedAt" < ${args.dayEnd}
              -- COALESCE, not an equality: a tracker that never reports
              -- ignition must not have its whole day discarded. NULL means
              -- "not reported", not "off".
              AND COALESCE(p."ignition", TRUE)
              AND p."speedKph" IS NOT NULL
              AND p."speedKph" >= ${args.minSpeedKph}
              AND p."speedKph" <= ${args.maxSpeedKph}
              AND p."source"::text IN (${Prisma.join(args.sources)})
        ),
        hits AS (
            SELECT pa."id" AS parcel_id,
                   f."recordedAt",
                   f.geom,
                   ST_Contains(
                       ST_Buffer(ST_Transform(pa."geometry", 32635), ${-args.inwardBufferM}::float8),
                       ST_Transform(f.geom, 32635)
                   ) AS well_inside
            FROM filtered f
            JOIN "Parcel" pa
              ON pa."tenantId" = ${args.tenantId}
             AND pa."deletedAt" IS NULL
             AND pa."geometry" IS NOT NULL
             AND ST_Intersects(pa."geometry", f.geom)
        ),
        marked AS (
            SELECT parcel_id, "recordedAt", well_inside,
                   CASE
                       WHEN "recordedAt" - LAG("recordedAt") OVER (
                                PARTITION BY parcel_id ORDER BY "recordedAt")
                            > (${args.runGapMinutes} * INTERVAL '1 minute')
                       THEN 1 ELSE 0
                   END AS breaks
            FROM hits
        ),
        runs AS (
            SELECT parcel_id, "recordedAt", well_inside,
                   SUM(breaks) OVER (
                       PARTITION BY parcel_id ORDER BY "recordedAt"
                   ) AS run_id
            FROM marked
        ),
        per_run AS (
            SELECT parcel_id, run_id,
                   MIN("recordedAt") AS started,
                   MAX("recordedAt") AS ended,
                   COUNT(*) AS points,
                   COUNT(*) FILTER (WHERE well_inside) AS inside_points
            FROM runs
            GROUP BY parcel_id, run_id
        ),
        kept AS (
            SELECT *
            FROM per_run
            WHERE ended - started >= (${args.minRunMinutes} * INTERVAL '1 minute')
        )
        SELECT parcel_id,
               CAST(ROUND(SUM(EXTRACT(EPOCH FROM (ended - started)) / 60.0)) AS int)
                   AS minutes,
               CAST(SUM(inside_points) AS int) AS inside_points,
               CAST(SUM(points) AS int) AS matched_points
        FROM kept
        GROUP BY parcel_id
    `;
}

/**
 * Is a machine's latest fix OUTSIDE its farm's area? — #2948 stage 5.
 *
 * Owner ruling 2026-11-13: the farm's area is the **union of 2 km buffers
 * around each parcel**, not the convex hull §7 originally proposed. For a
 * farm whose blocks are 50 km apart a hull swallows every town and road
 * between them, so a machine taken to a dealership might never count as away
 * — and an alert that cannot fire is worse than one that fires on a journey
 * somebody recognises. The accepted cost is the mirror image: a tractor
 * driving between two distant blocks of the same farm IS outside, and will
 * alert.
 *
 * ## A farm with no mapped parcels gets NO VERDICT, not "outside"
 *
 * `ST_Union` over zero rows is NULL, and `NOT ST_Contains(NULL, p)` is NULL
 * rather than true — but a `COALESCE(..., true)` written for tidiness would
 * turn "this farm has no area" into "every machine has left", which is an
 * alert per machine per run for a farm that has simply not drawn its blocks
 * yet. So `outside` comes back NULL in that case and the caller skips the
 * machine. The same reasoning applies to a parcel set that is entirely
 * null-geometry.
 *
 * ## Metres, and only after the transform
 *
 * The buffer is in METRES, so both the parcel and the point go through
 * EPSG:32635 first. In SRID 4326 a "2000" buffer is 2000 degrees, which is
 * not a distance and not an error either — it silently contains the planet.
 *
 * ## Simulated positions are INCLUDED here, unlike the derivation
 *
 * `workedParcelMatchesSql` excludes `SIMULATED` because a `WorkedParcel` row
 * feeds the ДНЕВНИК draft and the owner's rule is that simulated work must
 * never reach it. An ALERT is not the register: it is a notification about a
 * machine, and on a demo farm a simulated departure SHOULD raise one — that
 * is what a demo is for. Stated because the asymmetry between two queries in
 * the same file is exactly the kind of thing a later reader "fixes".
 */
export function machineAreaVerdictSql(args: {
    tenantId: string;
    assetId: string;
    /** Only consider fixes at or after this instant. */
    since: Date;
    /** Buffer in METRES. */
    bufferM: number;
}): Prisma.Sql {
    return Prisma.sql`
        WITH latest AS (
            SELECT p."recordedAt",
                   ST_SetSRID(ST_MakePoint(p."lon"::float8, p."lat"::float8), 4326) AS geom
            FROM "MachinePosition" p
            WHERE p."tenantId" = ${args.tenantId}
              AND p."assetId" = ${args.assetId}
              AND p."recordedAt" >= ${args.since}
            ORDER BY p."recordedAt" DESC
            LIMIT 1
        ),
        area AS (
            SELECT ST_Union(ST_Buffer(ST_Transform(pa."geometry", 32635), ${args.bufferM}::float8)) AS g
            FROM "Parcel" pa
            WHERE pa."tenantId" = ${args.tenantId}
              AND pa."deletedAt" IS NULL
              AND pa."geometry" IS NOT NULL
        )
        SELECT l."recordedAt" AS evaluated_at,
               CASE
                   WHEN a.g IS NULL THEN NULL
                   ELSE NOT ST_Contains(a.g, ST_Transform(l.geom, 32635))
               END AS outside
        FROM latest l CROSS JOIN area a
    `;
}

// ── Nitrate vulnerable zones (#3525) ──────────────────────────────────────

/**
 * Write ONE polygon of a zone: reproject from the source SRID, repair only
 * when invalid, and store it SUBDIVIDED (≤256 vertices a piece).
 *
 * One polygon per statement is the point. The official file is three
 * multipolygons of about a million points; `ST_MakeValid` over a whole zone
 * was OOM-killed on a test database, and production shares a small host with
 * two other products. A polygon at a time keeps every statement small.
 *
 * Returns `{ repaired, pieces }`: whether `ST_MakeValid` was needed, and how
 * many pieces were written.
 */
export function insertNitrateZonePolygonSql(args: {
    designationId: string;
    zoneName: string;
    polygon: Polygon;
    sourceSrid: number;
}): Prisma.Sql {
    const json = JSON.stringify(args.polygon);
    return Prisma.sql`
        WITH src AS (
            SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(${json}), ${args.sourceSrid}::int), 4326) AS g
        ), fixed AS (
            -- 'method=structure', not the default 'linework': measured on the
            -- largest real polygon (351k points, 1,820 holes, self-intersecting),
            -- linework peaked at 635 MB of backend memory and structure at 205
            -- MB — the same as merely parsing it. Structure is also the right
            -- meaning for an AREA: outer rings unioned, holes subtracted.
            SELECT CASE WHEN ST_IsValid(g) THEN g
                        ELSE ST_CollectionExtract(ST_MakeValid(g, 'method=structure'), 3) END AS g,
                   NOT ST_IsValid(g) AS repaired
            FROM src
        ), ins AS (
            INSERT INTO "NitrateZonePart" ("id", "designationId", "zoneName", "geometry")
            SELECT gen_random_uuid()::text, ${args.designationId}, ${args.zoneName}, piece.geom
            FROM fixed, LATERAL ST_Subdivide(fixed.g, 256) AS sub(geom), LATERAL ST_Dump(sub.geom) AS piece
            WHERE NOT ST_IsEmpty(piece.geom) AND GeometryType(piece.geom) = 'POLYGON'
            RETURNING 1
        )
        SELECT (SELECT repaired FROM fixed) AS repaired, (SELECT count(*)::int FROM ins) AS pieces`;
}

/** Piece count and total area (km², on the spheroid) of one designation. */
export function nitrateZoneDesignationStatsSql(designationId: string): Prisma.Sql {
    return Prisma.sql`
        SELECT count(*)::int AS "partCount",
               coalesce(sum(ST_Area("geometry"::geography)), 0) / 1e6 AS "areaKm2"
        FROM "NitrateZonePart"
        WHERE "designationId" = ${designationId}`;
}

/**
 * How much of one parcel lies inside one designation's zones.
 *
 * Tenant-scoped by equality, as `fieldParcelKeySql` is; at most one row, and
 * none for a parcel that is not the tenant's or is deleted. Areas are on the
 * spheroid (`::geography`), in m². An invalid outline is repaired for the
 * measurement only — nothing is written — and reported, because a farmer's
 * self-intersecting field is still a field.
 *
 * The overlap comes back as GeoJSON so a partial or near-boundary result can
 * be drawn; the pieces are unioned, so it is one shape and never the
 * subdivision's seams.
 */
export function nitrateZoneCoverageSql(tenantId: string, parcelId: string, designationId: string): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT "geometry" AS g
            FROM "Parcel"
            WHERE "id" = ${parcelId} AND "tenantId" = ${tenantId} AND "deletedAt" IS NULL
        ), pv AS (
            SELECT CASE
                       WHEN g IS NULL THEN NULL
                       WHEN ST_IsValid(g) THEN g
                       ELSE ST_CollectionExtract(ST_MakeValid(g), 3)
                   END AS g,
                   g IS NOT NULL AS "hasOutline",
                   g IS NOT NULL AND NOT ST_IsValid(g) AS "repaired"
            FROM p
        ), hit AS (
            SELECT ST_Union(ST_Intersection(z."geometry", pv.g)) AS i,
                   array_agg(DISTINCT z."zoneName") AS names
            FROM pv
            JOIN "NitrateZonePart" z
              ON z."designationId" = ${designationId}
             AND z."geometry" && pv.g
             AND ST_Intersects(z."geometry", pv.g)
        )
        SELECT pv."hasOutline",
               pv."repaired",
               CASE WHEN pv.g IS NULL OR ST_IsEmpty(pv.g) THEN NULL ELSE ST_Area(pv.g::geography) END AS "parcelM2",
               CASE WHEN hit.i IS NULL THEN 0 ELSE ST_Area(ST_CollectionExtract(hit.i, 3)::geography) END AS "insideM2",
               coalesce(hit.names, ARRAY[]::text[]) AS "zoneNames",
               CASE WHEN hit.i IS NULL OR ST_IsEmpty(ST_CollectionExtract(hit.i, 3)) THEN NULL
                    ELSE ST_AsGeoJSON(ST_CollectionExtract(hit.i, 3), 7) END AS "insideGeoJson"
        FROM pv CROSS JOIN hit`;
}

// ── Surface water and the no-fertiliser strips (roadmap step 2, #3521) ──

/**
 * Write a batch of OSM water features, already in WGS84 (Geofabrik ships
 * EPSG:4326). One JSON array per statement — a few hundred features — so
 * the 55k-feature load is a hundred-odd small statements, never one large
 * one (the zone load's lesson). An invalid shape is repaired, not dropped:
 * a stream drawn with a self-touching bend is still a stream.
 */
export function insertOsmWaterFeaturesSql(
    loadId: string,
    features: ReadonlyArray<{ osmId: string; kind: string; name: string | null; geometry: Geometry }>,
): Prisma.Sql {
    const json = JSON.stringify(features);
    return Prisma.sql`
        INSERT INTO "OsmWaterFeature" ("id", "loadId", "osmId", "kind", "name", "geometry")
        SELECT gen_random_uuid()::text, ${loadId}, e->>'osmId', e->>'kind', NULLIF(e->>'name', ''),
               CASE WHEN ST_IsValid(s.g) THEN s.g ELSE ST_MakeValid(s.g) END
        FROM jsonb_array_elements(${json}::jsonb) AS e,
             LATERAL (SELECT ST_SetSRID(ST_GeomFromGeoJSON((e->'geometry')::text), 4326) AS g) AS s
        WHERE NOT ST_IsEmpty(s.g)`;
}

/**
 * The water a parcel's strips are measured from (shared by `waterStripsSql`
 * and `waterZoneSql`): CTEs `p` (the parcel), `within` (counted water within
 * 50 m) and `u` (their union). See `waterStripsSql` for the lookup.
 */
function waterNearCtes(args: {
    tenantId: string;
    parcelId: string;
    kkkrCodes: readonly string[];
    osmLoadId: string | null;
}): Prisma.Sql {
    const codes = [...args.kkkrCodes];
    return Prisma.sql`
        WITH p AS (
            SELECT CASE WHEN ST_IsValid("geometry") THEN "geometry"
                        ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END AS g,
                   NOT ST_IsValid("geometry") AS repaired
            FROM "Parcel"
            WHERE "id" = ${args.parcelId} AND "tenantId" = ${args.tenantId}
              AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
        ), box AS (
            SELECT ST_Expand(g, 0.001) AS b FROM p
        ), kk AS (
            SELECT 'kkkr'::text AS source, c."cadastralId" AS ref, c."nusetype" AS raw, NULL::text AS name,
                   ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(c."geometry"::text), 4326)) AS w
            FROM "CadastreLookupParcel" c, box
            WHERE c."nusetype" = ANY(${codes}::text[]) AND c."geometry" IS NOT NULL
              AND c."maxLon" >= ST_XMin(box.b) AND c."minLon" <= ST_XMax(box.b)
              AND c."maxLat" >= ST_YMin(box.b) AND c."minLat" <= ST_YMax(box.b)
        ), os AS (
            SELECT 'osm'::text, f."osmId", f."kind", f."name", f."geometry"
            FROM "OsmWaterFeature" f, box
            WHERE f."loadId" = ${args.osmLoadId ?? ''} AND f."geometry" && box.b
        ), near AS (
            SELECT w.source, w.ref, w.raw, w.name, w.w, ST_Distance(w.w::geography, p.g::geography) AS d
            FROM (SELECT * FROM kk UNION ALL SELECT * FROM os) AS w, p
        ), within AS (
            SELECT * FROM near WHERE d <= 50
        ), u AS (
            SELECT ST_Union(w) AS uw FROM within
        )`;
}

/**
 * The surface water near one parcel and how much of the parcel lies within
 * 5, 10 and 50 m of it — from the cadastre's water parcels AND the current OSM
 * load together.
 *
 * Tenant-scoped by equality, like `nitrateZoneCoverageSql`; no row for a
 * parcel that is not the tenant's, is deleted or has no outline. Candidates
 * are found by box first (~0.001°, comfortably over 50 m at Bulgaria's
 * latitudes): the cadastre rows by their four derived bbox columns — their
 * outline is JSONB with no spatial index — and the OSM rows by GIST. Only
 * then is any distance measured, on the spheroid.
 *
 * `nearest` is the five closest features within 50 m, nearest first. The
 * strip areas are of the PARCEL inside each buffer, in m².
 */
export function waterStripsSql(args: {
    tenantId: string;
    parcelId: string;
    kkkrCodes: readonly string[];
    osmLoadId: string | null;
}): Prisma.Sql {
    return Prisma.sql`
        ${waterNearCtes(args)}
        SELECT p.repaired,
               ST_Area(p.g::geography) AS "parcelM2",
               (SELECT coalesce(json_agg(json_build_object(
                           'source', x.source, 'ref', x.ref, 'raw', x.raw, 'name', x.name, 'distanceM', x.d)
                           ORDER BY x.d), '[]'::json)
                  FROM (SELECT * FROM within ORDER BY d LIMIT 5) AS x) AS nearest,
               CASE WHEN u.uw IS NULL THEN 0
                    ELSE ST_Area(ST_Intersection(p.g, ST_Buffer(u.uw::geography, 5)::geometry)::geography) END AS "m2Within5",
               CASE WHEN u.uw IS NULL THEN 0
                    ELSE ST_Area(ST_Intersection(p.g, ST_Buffer(u.uw::geography, 10)::geometry)::geography) END AS "m2Within10",
               CASE WHEN u.uw IS NULL THEN 0
                    ELSE ST_Area(ST_Intersection(p.g, ST_Buffer(u.uw::geography, 50)::geometry)::geography) END AS "m2Within50"
        FROM p LEFT JOIN u ON true`;
}

/**
 * The part of one parcel within `metres` of counted surface water, as WGS84
 * GeoJSON (MultiPolygon) — the shut-off zone a sprayer or spreader is given
 * (#3540 step 7; owner 2026-12-19: water buffers). Null when no water is
 * within 50 m or the strip misses the parcel. The same water and the same
 * spheroid buffer as `waterStripsSql`, so the zone is exactly the strip the
 * «Какво важи» card measures.
 */
export function waterZoneSql(args: {
    tenantId: string;
    parcelId: string;
    kkkrCodes: readonly string[];
    osmLoadId: string | null;
    metres: number;
}): Prisma.Sql {
    return Prisma.sql`
        ${waterNearCtes(args)}
        , z AS (
            SELECT ST_CollectionExtract(ST_Intersection(p.g, ST_Buffer(u.uw::geography, ${args.metres}::float8)::geometry), 3) AS g
            FROM p JOIN u ON u.uw IS NOT NULL
        )
        SELECT ST_AsGeoJSON(ST_Multi(ST_ForcePolygonCW(z.g)), 8) AS geojson, ST_Area(z.g::geography) AS "areaM2"
        FROM z
        WHERE NOT ST_IsEmpty(z.g)`;
}

// ── Elevation and slope (roadmap step 3, #3521) ───────────────────────────

/**
 * Lets this transaction's `ST_FromGDALRaster` read a GeoTIFF. PostGIS ships
 * every GDAL driver DISABLED (`postgis.gdal_enabled_drivers = DISABLE_ALL`),
 * which is the right default for a database that reads rasters from callers;
 * the DEM loader enables exactly one driver, for exactly one transaction.
 */
export function enableGeoTiffForTransactionSql(): Prisma.Sql {
    return Prisma.sql`SET LOCAL postgis.gdal_enabled_drivers = 'GTiff'`;
}

/**
 * Write one Copernicus tile (a Cloud-Optimised GeoTIFF, as bytes) as 256×256
 * pieces. Measured on N43_E024: 225 pieces, 52 MB, 1.2 s. Must run in the
 * same transaction as `enableGeoTiffForTransactionSql`.
 */
export function insertDemTileSql(tileId: string, tiff: Buffer): Prisma.Sql {
    return Prisma.sql`
        INSERT INTO "DemRaster" ("id", "tileId", "rast")
        SELECT gen_random_uuid()::text, ${tileId}, t.rast
        FROM (SELECT ST_Tile(ST_FromGDALRaster(${tiff}::bytea), 256, 256) AS rast) AS t`;
}

/**
 * The slope under one parcel, from the elevation pieces it sits on.
 *
 * The elevation is in WGS84 degrees, whose pixels are not square in metres
 * (at 43°N a degree of longitude is ~0.73 of one of latitude), so the clip —
 * with a margin, so edge pixels have neighbours — is REPROJECTED to UTM 35N
 * before `ST_Slope`, giving ~26 m square pixels and a slope in true degrees.
 * Only then is it clipped to the parcel.
 *
 * Six classes split at every threshold either order uses, so one count serves
 * both: ДЗЕС writes percent (5% = 2.862°, 10% = 5.711°), the nitrate
 * programme degrees (3°, 6°, 12°).
 *
 * Tenant-scoped by equality, like `nitrateZoneCoverageSql`. Always one row;
 * `hasOutline` false for a parcel that is not the tenant's, is deleted or has
 * no outline, and `pixels` NULL when no elevation lies under it.
 */
export function parcelSlopeSql(tenantId: string, parcelId: string): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT CASE WHEN ST_IsValid("geometry") THEN "geometry"
                        ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END AS g
            FROM "Parcel"
            WHERE "id" = ${parcelId} AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
        ), r AS (
            SELECT ST_Union(ST_Clip(d."rast", ST_Expand(p.g, 0.001))) AS rast
            FROM "DemRaster" d, p
            WHERE ST_ConvexHull(d."rast") && ST_Expand(p.g, 0.001)
        ), s AS (
            SELECT ST_Slope(ST_Transform(r.rast, 32635, 'Bilinear'), 1, '32BF', 'DEGREES', 1.0) AS rast
            FROM r WHERE r.rast IS NOT NULL
        ), c AS (
            SELECT ST_Clip(s.rast, ST_Transform(p.g, 32635), true) AS rast FROM s, p
        ), lp AS (
            -- Where the slope label sits on a map: the centre of the largest
            -- circle that fits inside the outline (the pole of
            -- inaccessibility), worked out in metres. Unlike a centroid it is
            -- always INSIDE, and on an L- or crescent-shaped field the
            -- centroid is not.
            SELECT ST_Transform((ST_MaximumInscribedCircle(ST_Transform(p.g, 32635))).center, 4326) AS pt FROM p
        ), k AS (
            SELECT ST_Reclass(c.rast, 1,
                       '[0-2.862):1, [2.862-3):2, [3-5.711):3, [5.711-6):4, [6-12]:5, (12-90]:6', '8BUI', 0) AS rast
            FROM c
        )
        SELECT EXISTS (SELECT 1 FROM p) AS "hasOutline",
               (SELECT ST_XMin(g) FROM p) AS "west", (SELECT ST_XMax(g) FROM p) AS "east",
               (SELECT ST_YMin(g) FROM p) AS "south", (SELECT ST_YMax(g) FROM p) AS "north",
               (SELECT ST_X(pt) FROM lp) AS "labelLon", (SELECT ST_Y(pt) FROM lp) AS "labelLat",
               (SELECT (ST_SummaryStats(rast, 1, true)).count FROM c) AS "pixels",
               (SELECT (ST_SummaryStats(rast, 1, true)).mean FROM c) AS "meanDeg",
               (SELECT ST_Quantile(rast, 1, true, 0.5) FROM c) AS "medianDeg",
               (SELECT ST_Quantile(rast, 1, true, 0.9) FROM c) AS "p90Deg",
               (SELECT ST_PixelWidth(rast) FROM c) AS "pixelM",
               (SELECT coalesce(json_agg(json_build_object('cls', (vc).value, 'n', (vc).count)), '[]'::json)
                  FROM (SELECT ST_ValueCount(rast, 1, true) AS vc FROM k) AS x) AS "classes"`;
}

/**
 * A guidance line ACROSS the slope for one parcel (#3615; owner 2026-12-19:
 * straight, in addition to the edge line, over 10 % — ДЗЕС 5): the field's main
 * downhill direction is the slope-weighted mean of the elevation's aspect
 * over the parcel, and the line runs at right angles to it — along the
 * contour — through the centre of the largest circle that fits inside the
 * outline, as far as the outline goes (its longest piece inside).
 *
 * The same elevation, reprojection and slope as `parcelSlopeSql`, so the
 * median here is the card's median. `consistency` is the mean resultant
 * length (0–1): near 1 the field slopes one way; near 0 it has no single
 * downhill direction and a straight contour line means little.
 */
export function parcelContourLineSql(tenantId: string, parcelId: string): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT CASE WHEN ST_IsValid("geometry") THEN "geometry"
                        ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END AS g
            FROM "Parcel"
            WHERE "id" = ${parcelId} AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
        ), r AS (
            SELECT ST_Union(ST_Clip(d."rast", ST_Expand(p.g, 0.001))) AS rast
            FROM "DemRaster" d, p
            WHERE ST_ConvexHull(d."rast") && ST_Expand(p.g, 0.001)
        ), t AS (
            SELECT ST_Transform(r.rast, 32635, 'Bilinear') AS rast FROM r WHERE r.rast IS NOT NULL
        ), sa AS (
            SELECT ST_Clip(ST_Slope(t.rast, 1, '32BF', 'DEGREES', 1.0), ST_Transform(p.g, 32635), true) AS slope,
                   ST_Clip(ST_Aspect(t.rast, 1, '32BF', 'DEGREES', true), ST_Transform(p.g, 32635), true) AS aspect
            FROM t, p
        ), px AS (
            SELECT s.val AS slope, a.val AS aspect
            FROM sa
            CROSS JOIN LATERAL ST_PixelAsCentroids(sa.slope, 1, true) s
            JOIN LATERAL ST_PixelAsCentroids(sa.aspect, 1, true) a ON a.x = s.x AND a.y = s.y
            WHERE a.val >= 0
        ), v AS (
            SELECT sum(sin(radians(aspect)) * slope) AS sx, sum(cos(radians(aspect)) * slope) AS cy, sum(slope) AS w
            FROM px
        ), c AS (
            SELECT (ST_MaximumInscribedCircle(ST_Transform(p.g, 32635))).center AS pt, ST_Transform(p.g, 32635) AS gu FROM p
        ), line AS (
            -- Downhill bearing θ = atan2(Σ sin·w, Σ cos·w); the contour runs at θ + 90°.
            SELECT ST_MakeLine(
                       ST_Translate(c.pt, -20000 * cos(atan2(v.sx, v.cy)), 20000 * sin(atan2(v.sx, v.cy))),
                       ST_Translate(c.pt, 20000 * cos(atan2(v.sx, v.cy)), -20000 * sin(atan2(v.sx, v.cy)))) AS l,
                   c.gu
            FROM c, v WHERE v.w > 0
        ), inside AS (
            SELECT d.geom AS seg FROM line CROSS JOIN LATERAL ST_Dump(ST_CollectionExtract(ST_Intersection(line.gu, line.l), 2)) d
            ORDER BY ST_Length(d.geom) DESC LIMIT 1
        )
        SELECT (SELECT ST_Quantile(slope, 1, true, 0.5) FROM sa) AS "medianDeg",
               (SELECT degrees(atan2(sx, cy)) FROM v) AS "downhillDeg",
               (SELECT CASE WHEN w > 0 THEN sqrt(sx * sx + cy * cy) / w END FROM v) AS "consistency",
               (SELECT ST_X(ST_Transform(ST_StartPoint(seg), 4326)) FROM inside) AS "aLon",
               (SELECT ST_Y(ST_Transform(ST_StartPoint(seg), 4326)) FROM inside) AS "aLat",
               (SELECT ST_X(ST_Transform(ST_EndPoint(seg), 4326)) FROM inside) AS "bLon",
               (SELECT ST_Y(ST_Transform(ST_EndPoint(seg), 4326)) FROM inside) AS "bLat",
               (SELECT ST_Length(seg) FROM inside) AS "lengthM"`;
}

/** The box of every live parcel with an outline — which elevation tiles farms need. */
export function liveParcelBoxesSql(): Prisma.Sql {
    return Prisma.sql`
        SELECT ST_XMin("geometry") AS west, ST_YMin("geometry") AS south,
               ST_XMax("geometry") AS east, ST_YMax("geometry") AS north
        FROM "Parcel" WHERE "deletedAt" IS NULL AND "geometry" IS NOT NULL`;
}

// ── Landscape features from canopy heights (#3575, roadmap step 5) ─────────

/**
 * What a parcel's canopy scan needs before it fetches anything: whether it
 * has an outline, a hash of that outline (a changed outline is scanned again),
 * and the box to read — the outline grown by `bufferM` metres (owner
 * 2026-12-18: features up to 5 m outside count), in web mercator, the canopy
 * map's own projection, plus its WGS84 corners to name the tile(s).
 */
export function landscapeScanAreaSql(tenantId: string, parcelId: string, bufferM: number): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT "geometry" AS raw,
                   CASE WHEN ST_IsValid("geometry") THEN "geometry"
                        ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END AS g
            FROM "Parcel"
            WHERE "id" = ${parcelId} AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
        ), a AS (
            SELECT ST_Transform(ST_Buffer(ST_Transform(p.g, 32635), ${bufferM}::float8), 3857) AS m FROM p
        )
        SELECT EXISTS (SELECT 1 FROM p) AS "hasOutline",
               (SELECT md5(ST_AsBinary(raw)) FROM p) AS "outlineHash",
               (SELECT ST_XMin(m) FROM a) AS "west", (SELECT ST_YMin(m) FROM a) AS "south",
               (SELECT ST_XMax(m) FROM a) AS "east", (SELECT ST_YMax(m) FROM a) AS "north",
               (SELECT ST_XMin(ST_Transform(m, 4326)) FROM a) AS "lonMin", (SELECT ST_YMin(ST_Transform(m, 4326)) FROM a) AS "latMin",
               (SELECT ST_XMax(ST_Transform(m, 4326)) FROM a) AS "lonMax", (SELECT ST_YMax(ST_Transform(m, 4326)) FROM a) AS "latMax"`;
}

/**
 * Woody patches in a canopy window (PostGIS raster WKB, hex, EPSG:3857):
 * pixels of `minHeightM` or more, polygonised, crowns a pixel apart merged
 * (a ~0.75 m closing — one crown is often two touching blobs), clipped to the
 * outline grown by `bufferM`, one row per patch with what classifying it
 * needs. `cluster` groups patches within `rowGapM` of each other — ДЗЕС 8's
 * tree row allows crowns up to 5 m apart — with that group's envelope sides,
 * so a row of separate crowns can be told from scattered trees.
 *
 * Measured in UTM 35N, the zone covering Bulgaria's fields.
 */
export function canopyPatchesSql(args: {
    tenantId: string;
    parcelId: string;
    rasterHex: string;
    minHeightM: number;
    bufferM: number;
    rowGapM: number;
}): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT CASE WHEN ST_IsValid("geometry") THEN "geometry"
                        ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END AS g
            FROM "Parcel"
            WHERE "id" = ${args.parcelId} AND "tenantId" = ${args.tenantId}
              AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
        ), area AS (
            SELECT ST_Buffer(ST_Transform(p.g, 32635), ${args.bufferM}::float8) AS a FROM p
        ), r AS (
            SELECT ${args.rasterHex}::raster AS rast
        ), m AS (
            SELECT ST_Reclass(r.rast, 1, ${`[0-${args.minHeightM}):0, [${args.minHeightM}-255]:1`}, '8BUI', 0) AS rast FROM r
        ), px AS (
            SELECT (ST_DumpAsPolygons(m.rast, 1, true)).geom AS g FROM m
        ), u AS (
            SELECT ST_Union(ST_Transform(px.g, 32635)) AS g FROM px
        ), c AS (
            SELECT ST_Buffer(ST_Buffer(u.g, 0.75), -0.75) AS g FROM u WHERE u.g IS NOT NULL
        ), clipped AS (
            SELECT ST_Intersection(c.g, area.a) AS g FROM c, area
        ), parts AS (
            SELECT (ST_Dump(clipped.g)).geom AS g FROM clipped
        ), measured AS (
            SELECT g, ST_Area(g) AS area, ST_OrientedEnvelope(g) AS env,
                   ST_ClusterDBSCAN(g, eps := ${args.rowGapM}::float8, minpoints := 1) OVER () AS cluster
            FROM parts WHERE ST_Area(g) > 0
        ), clusters AS (
            SELECT cluster, count(*) AS members, ST_OrientedEnvelope(ST_Collect(g)) AS env,
                   ST_AsGeoJSON(ST_Multi(ST_Transform(ST_Union(g), 4326)), 7) AS geojson,
                   sum(ST_Area(g)) AS area
            FROM measured GROUP BY cluster
        )
        SELECT m.cluster,
               ST_AsGeoJSON(ST_Multi(ST_Transform(m.g, 4326)), 7) AS geojson,
               m.area AS "areaM2",
               greatest(ST_Distance(ST_PointN(ST_ExteriorRing(m.env), 1), ST_PointN(ST_ExteriorRing(m.env), 2)),
                        ST_Distance(ST_PointN(ST_ExteriorRing(m.env), 2), ST_PointN(ST_ExteriorRing(m.env), 3))) AS "lengthM",
               least(ST_Distance(ST_PointN(ST_ExteriorRing(m.env), 1), ST_PointN(ST_ExteriorRing(m.env), 2)),
                     ST_Distance(ST_PointN(ST_ExteriorRing(m.env), 2), ST_PointN(ST_ExteriorRing(m.env), 3))) AS "widthM",
               (SELECT (ST_SummaryStats(ST_Clip(r.rast, ST_Transform(m.g, 3857)), 1, true)).max FROM r) AS "maxHeightM",
               ST_X(ST_Transform(ST_PointOnSurface(m.g), 4326)) AS lon,
               ST_Y(ST_Transform(ST_PointOnSurface(m.g), 4326)) AS lat,
               cl.members AS "clusterMembers",
               cl.geojson AS "clusterGeojson",
               cl.area AS "clusterAreaM2",
               greatest(ST_Distance(ST_PointN(ST_ExteriorRing(cl.env), 1), ST_PointN(ST_ExteriorRing(cl.env), 2)),
                        ST_Distance(ST_PointN(ST_ExteriorRing(cl.env), 2), ST_PointN(ST_ExteriorRing(cl.env), 3))) AS "clusterLengthM",
               least(ST_Distance(ST_PointN(ST_ExteriorRing(cl.env), 1), ST_PointN(ST_ExteriorRing(cl.env), 2)),
                     ST_Distance(ST_PointN(ST_ExteriorRing(cl.env), 2), ST_PointN(ST_ExteriorRing(cl.env), 3))) AS "clusterWidthM"
        FROM measured m JOIN clusters cl ON cl.cluster = m.cluster`;
}

/**
 * Write one detected feature (GeoJSON, WGS84) as SUGGESTED — unless it
 * overlaps one the farmer already decided on, which a rescan must not undo.
 */
export function insertLandscapeFeatureSql(f: {
    id: string;
    tenantId: string;
    parcelId: string;
    kind: string;
    geojson: string;
    areaM2: number;
    lengthM: number;
    widthM: number;
    maxHeightM: number;
    imageryDate: string | null;
    source: string;
}): Prisma.Sql {
    return Prisma.sql`
        INSERT INTO "LandscapeFeature"
            ("id", "tenantId", "parcelId", "kind", "status", "geometry", "areaM2", "lengthM", "widthM",
             "maxHeightM", "imageryDate", "source", "createdAt", "updatedAt")
        SELECT ${f.id}, ${f.tenantId}, ${f.parcelId}, ${f.kind}::"LandscapeFeatureKind", 'SUGGESTED', n.g,
               ${f.areaM2}, ${f.lengthM}, ${f.widthM}, ${f.maxHeightM}, ${f.imageryDate}::date, ${f.source}, now(), now()
        FROM (SELECT ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(${f.geojson}), 4326)) AS g) n
        -- A rescan never brings back what the farmer confirmed, redrew or deleted.
        WHERE NOT EXISTS (
            SELECT 1 FROM "LandscapeFeature" e
            WHERE e."tenantId" = ${f.tenantId} AND e."parcelId" = ${f.parcelId}
              AND e."status" <> 'SUGGESTED' AND ST_Intersects(e."geometry", n.g))`;
}

/** A parcel's features with their outlines as GeoJSON, newest decisions first. */
export function landscapeFeaturesSql(tenantId: string, parcelId: string): Prisma.Sql {
    return Prisma.sql`
        SELECT "id", "kind"::text AS kind, "status"::text AS status, "areaM2", "lengthM", "widthM", "maxHeightM",
               to_char("imageryDate", 'YYYY-MM-DD') AS "imageryDate", "source", "decidedAt",
               "satelliteCheck"::text AS "satelliteCheck", "satelliteCheckedAt", "satelliteMonths",
               ST_AsGeoJSON("geometry", 7) AS geojson
        FROM "LandscapeFeature"
        WHERE "tenantId" = ${tenantId} AND "parcelId" = ${parcelId} AND "status" <> 'DELETED'
        ORDER BY "areaM2" DESC`;
}

/**
 * Redraw a feature (web): the new outline replaces the detected one and its
 * measurements are taken again; the source becomes the farmer.
 */
export function reshapeLandscapeFeatureSql(tenantId: string, id: string, geojson: string, userId: string): Prisma.Sql {
    return Prisma.sql`
        WITH g AS (SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${geojson}), 4326)), 3)) AS g),
             u AS (SELECT g.g, ST_Transform(g.g, 32635) AS m, ST_OrientedEnvelope(ST_Transform(g.g, 32635)) AS env FROM g)
        UPDATE "LandscapeFeature" f
           SET "geometry" = u.g,
               "areaM2" = ST_Area(u.m),
               "lengthM" = greatest(ST_Distance(ST_PointN(ST_ExteriorRing(u.env), 1), ST_PointN(ST_ExteriorRing(u.env), 2)),
                                    ST_Distance(ST_PointN(ST_ExteriorRing(u.env), 2), ST_PointN(ST_ExteriorRing(u.env), 3))),
               "widthM" = least(ST_Distance(ST_PointN(ST_ExteriorRing(u.env), 1), ST_PointN(ST_ExteriorRing(u.env), 2)),
                                ST_Distance(ST_PointN(ST_ExteriorRing(u.env), 2), ST_PointN(ST_ExteriorRing(u.env), 3))),
               "source" = 'farmer', "status" = 'CONFIRMED', "decidedAt" = now(), "decidedById" = ${userId}, "updatedAt" = now()
          FROM u
         WHERE f."id" = ${id} AND f."tenantId" = ${tenantId} AND f."status" <> 'DELETED'
           AND NOT ST_IsEmpty(u.g)
        RETURNING f."id"`;
}

/**
 * A feature the farmer drew (#3619): CONFIRMED, source `farmer`, measured as
 * a redraw is. Written only if it touches the parcel or the 5 m round it the
 * scan also reads — a hedge on the boundary is the parcel's, one in the next
 * field is not. Returns the new id, or no row when it lies off the parcel.
 */
export function insertFarmerLandscapeFeatureSql(f: {
    id: string;
    tenantId: string;
    parcelId: string;
    kind: string;
    geojson: string;
    userId: string;
}): Prisma.Sql {
    return Prisma.sql`
        WITH g AS (SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${f.geojson}), 4326)), 3)) AS g),
             u AS (SELECT g.g, ST_Transform(g.g, 32635) AS m, ST_OrientedEnvelope(ST_Transform(g.g, 32635)) AS env FROM g),
             p AS (SELECT "geometry" AS pg FROM "Parcel"
                   WHERE "id" = ${f.parcelId} AND "tenantId" = ${f.tenantId} AND "deletedAt" IS NULL AND "geometry" IS NOT NULL)
        INSERT INTO "LandscapeFeature"
            ("id", "tenantId", "parcelId", "kind", "status", "geometry", "areaM2", "lengthM", "widthM", "maxHeightM",
             "imageryDate", "source", "decidedAt", "decidedById", "createdAt", "updatedAt")
        SELECT ${f.id}, ${f.tenantId}, ${f.parcelId}, ${f.kind}::"LandscapeFeatureKind", 'CONFIRMED', u.g, ST_Area(u.m),
               greatest(ST_Distance(ST_PointN(ST_ExteriorRing(u.env), 1), ST_PointN(ST_ExteriorRing(u.env), 2)),
                        ST_Distance(ST_PointN(ST_ExteriorRing(u.env), 2), ST_PointN(ST_ExteriorRing(u.env), 3))),
               least(ST_Distance(ST_PointN(ST_ExteriorRing(u.env), 1), ST_PointN(ST_ExteriorRing(u.env), 2)),
                     ST_Distance(ST_PointN(ST_ExteriorRing(u.env), 2), ST_PointN(ST_ExteriorRing(u.env), 3))),
               0, NULL, 'farmer', now(), ${f.userId}, now(), now()
        FROM u CROSS JOIN p
        WHERE NOT ST_IsEmpty(u.g) AND ST_DWithin(u.g::geography, p.pg::geography, 5)
        RETURNING "id"`;
}

/**
 * Parcels whose landscape scan is missing or was taken of a different outline
 * — the nightly sweep's queue (#3575). Cross-tenant by design, so it is read
 * through the privileged client; oldest outlines first.
 */
export function parcelsNeedingLandscapeScanSql(limit: number): Prisma.Sql {
    return Prisma.sql`
        SELECT p."tenantId", p."id" AS "parcelId"
        FROM "Parcel" p
        LEFT JOIN "LandscapeFeatureScan" s ON s."parcelId" = p."id"
        WHERE p."deletedAt" IS NULL AND p."geometry" IS NOT NULL
          AND (s."id" IS NULL OR s."outlineHash" <> md5(ST_AsBinary(p."geometry")))
        ORDER BY p."updatedAt" ASC
        LIMIT ${limit}`;
}

// ── Sentinel-2 NDVI per parcel per month (#3582, roadmap step 6) ───────────

/**
 * A parcel's outline grown by `bufferM`, as a box in WGS84 (for the STAC
 * search) and in each UTM zone Bulgaria's scenes come in (34N and 35N), so
 * a scene of either zone can be read without another query in between.
 */
export function parcelImageryBoxesSql(tenantId: string, parcelId: string, bufferM: number): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT ST_Buffer(ST_Transform(
                     CASE WHEN ST_IsValid("geometry") THEN "geometry"
                          ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END, 32635), ${bufferM}::float8) AS g
            FROM "Parcel"
            WHERE "id" = ${parcelId} AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
        ), b AS (
            SELECT ST_Transform(g, 4326) AS w, g AS z35, ST_Transform(g, 32634) AS z34 FROM p
        )
        SELECT EXISTS (SELECT 1 FROM p) AS "hasOutline",
               ST_XMin(w) AS "west", ST_YMin(w) AS "south", ST_XMax(w) AS "east", ST_YMax(w) AS "north",
               ST_XMin(z35) AS "minX35", ST_YMin(z35) AS "minY35", ST_XMax(z35) AS "maxX35", ST_YMax(z35) AS "maxY35",
               ST_XMin(z34) AS "minX34", ST_YMin(z34) AS "minY34", ST_XMax(z34) AS "maxX34", ST_YMax(z34) AS "maxY34"
        FROM (SELECT 1) one LEFT JOIN b ON true`;
}

/**
 * Write one month for a parcel: the scene's NDVI raster (WKB hex), or a row
 * with no scene when the month had none clear enough. Replaces the month.
 */
export function upsertParcelNdviMonthSql(m: {
    id: string;
    tenantId: string;
    parcelId: string;
    month: string;
    sceneId: string | null;
    acquiredOn: string | null;
    clearShare: number | null;
    rasterHex: string | null;
}): Prisma.Sql {
    return Prisma.sql`
        INSERT INTO "ParcelNdviMonth" ("id", "tenantId", "parcelId", "month", "sceneId", "acquiredOn", "clearShare", "rast", "checkedAt")
        VALUES (${m.id}, ${m.tenantId}, ${m.parcelId}, ${m.month}::date, ${m.sceneId}, ${m.acquiredOn}::date,
                ${m.clearShare}, ${m.rasterHex}::raster, now())
        ON CONFLICT ("parcelId", "month") DO UPDATE
           SET "sceneId" = EXCLUDED."sceneId", "acquiredOn" = EXCLUDED."acquiredOn",
               "clearShare" = EXCLUDED."clearShare", "rast" = EXCLUDED."rast", "checkedAt" = now()`;
}

/** A parcel's stored months: which have a scene, and when each was last checked. */
export function parcelNdviMonthsSql(tenantId: string, parcelId: string): Prisma.Sql {
    return Prisma.sql`
        SELECT to_char("month", 'YYYY-MM-DD') AS month, "sceneId", to_char("acquiredOn", 'YYYY-MM-DD') AS "acquiredOn",
               "clearShare", "checkedAt",
               CASE WHEN "rast" IS NULL THEN NULL ELSE (ST_SummaryStats("rast", 1, true)).mean END AS "meanNdvi"
        FROM "ParcelNdviMonth"
        WHERE "tenantId" = ${tenantId} AND "parcelId" = ${parcelId}
        ORDER BY "month"`;
}

/** Parcels whose NDVI months are least recently checked — the nightly sweep's queue. Privileged. */
export function parcelsForNdviSyncSql(limit: number): Prisma.Sql {
    return Prisma.sql`
        SELECT p."tenantId", p."id" AS "parcelId"
        FROM "Parcel" p
        LEFT JOIN (SELECT "parcelId", max("checkedAt") AS last FROM "ParcelNdviMonth" GROUP BY "parcelId") m
               ON m."parcelId" = p."id"
        WHERE p."deletedAt" IS NULL AND p."geometry" IS NOT NULL
        ORDER BY m.last ASC NULLS FIRST
        LIMIT ${limit}`;
}

/**
 * For each of a parcel's landscape features, month by month over May–
 * September: the median NDVI of the 10 m pixels whose CENTRES lie inside the
 * feature, and the field's median outside every feature (with 10 m kept clear
 * so a crown's edge does not leak into "the field"). The 12-month check for
 * cleared features (#3583) decides from these.
 *
 * `pixels` are the CLEAR ones of that month (cloud and shadow are nodata);
 * `gridPixels` are all whose centres lie inside, the same whatever the
 * weather, so a cloudy summer is not read as a small feature (#4021).
 */
export function featureNdviMonthsSql(tenantId: string, parcelId: string): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT CASE WHEN ST_IsValid("geometry") THEN "geometry"
                        ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END AS g
            FROM "Parcel"
            WHERE "id" = ${parcelId} AND "tenantId" = ${tenantId} AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
        ), f AS (
            SELECT "id", "geometry" AS g FROM "LandscapeFeature"
            WHERE "tenantId" = ${tenantId} AND "parcelId" = ${parcelId} AND "status" <> 'DELETED' AND "geometry" IS NOT NULL
              -- Low scrub (#3584) is not a feature whose trees could be cleared.
              AND "kind" NOT IN ('LOW_SCRUB', 'GREEN_PART')
        ), m AS (
            SELECT "month", "rast", ST_SRID("rast") AS srid FROM "ParcelNdviMonth"
            WHERE "tenantId" = ${tenantId} AND "parcelId" = ${parcelId} AND "rast" IS NOT NULL
              AND extract(month FROM "month") BETWEEN 5 AND 9
        ), field AS (
            SELECT m."month",
                   (SELECT ST_Quantile(ST_Clip(m."rast", ST_Transform(
                        ST_Difference(p.g, coalesce((SELECT ST_Transform(ST_Buffer(ST_Transform(ST_Union(f.g), 32635), 10), 4326) FROM f),
                                                     ST_GeomFromText('POLYGON EMPTY', 4326))), m.srid)), 1, true, 0.5)
                    FROM p) AS median
            FROM m
        )
        SELECT f."id" AS "featureId", to_char(m."month", 'YYYY-MM-DD') AS month,
               (ST_SummaryStats(c.r, 1, true)).count AS pixels,
               coalesce((ST_SummaryStats(ST_Clip(
                   ST_AddBand(ST_MakeEmptyRaster(m."rast"), 1, '8BUI'::text, 1::float8, 0::float8),
                   ST_Transform(f.g, m.srid)), 1, true)).count, 0) AS "gridPixels",
               CASE WHEN (ST_SummaryStats(c.r, 1, true)).count > 0 THEN ST_Quantile(c.r, 1, true, 0.5) END AS "featureMedian",
               field.median AS "fieldMedian"
        FROM f CROSS JOIN m
        JOIN field ON field."month" = m."month"
        CROSS JOIN LATERAL (SELECT ST_Clip(m."rast", ST_Transform(f.g, m.srid)) AS r) c
        ORDER BY f."id", m."month"`;
}

/**
 * Low-scrub candidates on one parcel (#3584, roadmap step 6c), from its
 * stored NDVI months — scrub under 2 m, which the canopy map cannot see.
 *
 * A BARE month is one whose field median NDVI is under `bareMax` (stubble,
 * ploughed ground). In each, the 10 m pixels at or over `greenMin` are
 * "green while the field is bare". A candidate is where that held in at
 * least TWO bare months — a single month is a weed flush or a late crop
 * patch. Only inside the parcel shrunk by `edgeM` (a margin, a road verge,
 * the neighbour's trees), and `edgeM` clear of every landscape feature that
 * is not itself low scrub, so a tree group is never re-suggested as scrub.
 * Polygons of at least `minAreaM2`.
 *
 * Distances in metres via UTM 35N, as the other buffers here do: across
 * Bulgaria the error is centimetres on a 10 m buffer.
 */
export function scrubCandidatesSql(
    tenantId: string,
    parcelId: string,
    opts: { bareMax: number; greenMin: number; edgeM: number; minAreaM2: number },
): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT CASE WHEN ST_IsValid("geometry") THEN "geometry"
                        ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END AS g
            FROM "Parcel"
            WHERE "id" = ${parcelId} AND "tenantId" = ${tenantId} AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
        ), feat AS (
            SELECT ST_Union(ST_Transform(ST_Buffer(ST_Transform("geometry", 32635), ${opts.edgeM}::float8), 4326)) AS g
            FROM "LandscapeFeature"
            WHERE "tenantId" = ${tenantId} AND "parcelId" = ${parcelId} AND "status" <> 'DELETED'
              AND "kind" NOT IN ('LOW_SCRUB', 'GREEN_PART') AND "geometry" IS NOT NULL
        ), area AS (
            SELECT CASE WHEN feat.g IS NULL THEN i.g ELSE ST_Difference(i.g, feat.g) END AS g
            FROM (SELECT ST_Transform(ST_Buffer(ST_Transform(p.g, 32635), -(${opts.edgeM}::float8)), 4326) AS g FROM p) i
            LEFT JOIN feat ON true
            WHERE NOT ST_IsEmpty(i.g)
        ), m AS (
            SELECT "month", "rast", ST_SRID("rast") AS srid FROM "ParcelNdviMonth"
            WHERE "tenantId" = ${tenantId} AND "parcelId" = ${parcelId} AND "rast" IS NOT NULL
        ), bare AS (
            SELECT m."month", m."rast", m.srid
            FROM m CROSS JOIN p
            WHERE ST_Quantile(ST_Clip(m."rast", ST_Transform(p.g, m.srid)), 1, true, 0.5) < ${opts.bareMax}::float8
        ), green AS (
            SELECT b."month", ST_Union(ST_Transform(d.geom, 4326)) AS g
            FROM bare b CROSS JOIN area a
            CROSS JOIN LATERAL ST_DumpAsPolygons(
                ST_MapAlgebra(ST_Clip(b."rast", ST_Transform(a.g, b.srid)), 1, '8BUI',
                              ${`CASE WHEN [rast] >= ${opts.greenMin} THEN 1 ELSE NULL END`}, 0)
            ) d
            WHERE d.val = 1
            GROUP BY b."month"
        ), pairs AS (
            SELECT ST_Intersection(x.g, y.g) AS g FROM green x JOIN green y ON x."month" < y."month"
        ), cand AS (
            SELECT (ST_Dump(ST_CollectionExtract(ST_Union(g), 3))).geom AS g FROM pairs WHERE NOT ST_IsEmpty(g)
        )
        SELECT ST_AsGeoJSON(ST_Multi(c.g), 7) AS geojson,
               ST_Area(c.g::geography) AS "areaM2",
               (SELECT count(*) FROM bare) AS "bareMonths",
               (SELECT count(*) FROM green
                 WHERE ST_Area(ST_Intersection(green.g, c.g)::geography) >= 0.5 * ST_Area(c.g::geography)) AS "greenMonths",
               ST_X(ST_PointOnSurface(c.g)) AS lon, ST_Y(ST_PointOnSurface(c.g)) AS lat,
               greatest(ST_Distance(ST_PointN(r.ring, 1), ST_PointN(r.ring, 2)), ST_Distance(ST_PointN(r.ring, 2), ST_PointN(r.ring, 3))) AS "lengthM",
               least(ST_Distance(ST_PointN(r.ring, 1), ST_PointN(r.ring, 2)), ST_Distance(ST_PointN(r.ring, 2), ST_PointN(r.ring, 3))) AS "widthM"
        FROM cand c
        CROSS JOIN LATERAL (SELECT ST_ExteriorRing(ST_OrientedEnvelope(ST_Transform(c.g, 32635))) AS ring) r
        WHERE ST_Area(c.g::geography) >= ${opts.minAreaM2}::float8
        ORDER BY ST_Area(c.g::geography) DESC`;
}

/** How many of a parcel's stored months are BARE (field median NDVI under `bareMax`). */
export function bareMonthCountSql(tenantId: string, parcelId: string, bareMax: number): Prisma.Sql {
    return Prisma.sql`
        SELECT count(*) AS n
        FROM "ParcelNdviMonth" m
        JOIN "Parcel" p ON p."id" = m."parcelId" AND p."tenantId" = m."tenantId"
        WHERE m."tenantId" = ${tenantId} AND m."parcelId" = ${parcelId} AND m."rast" IS NOT NULL AND p."geometry" IS NOT NULL
          AND ST_Quantile(ST_Clip(m."rast", ST_Transform(p."geometry", ST_SRID(m."rast"))), 1, true, 0.5) < ${bareMax}::float8`;
}

// ── The СЕУ upload pack (#3540, roadmap step 7) ────────────────────────────

/**
 * A farm's (or one block's) parcels as the СЕУ pack needs them: one row per
 * POLYGON PART (СЕУ splits a multipolygon itself; we split it first so the
 * farmer sees what will arrive), with the checks ДФЗ's guide lists run here,
 * BEFORE anything is written, and nothing repaired — a fix would change the
 * declared area. Outer rings clockwise, holes counter-clockwise (ESRI's rule).
 */
export function seuExportPartsSql(tenantId: string, locationId: string | null): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (
            SELECT "id", "name", "ekatte", "cadastralId", "geometry" AS g
            FROM "Parcel"
            WHERE "tenantId" = ${tenantId} AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
              AND (${locationId}::text IS NULL OR "locationId" = ${locationId})
        )
        SELECT p."id" AS "parcelId", p."name", p."ekatte", p."cadastralId",
               ST_IsValid(p.g) AS valid,
               CASE WHEN NOT ST_IsValid(p.g) THEN ST_IsValidReason(p.g) END AS reason,
               d.path[1] AS part,
               ST_NPoints(d.geom) AS "nPoints",
               ST_AsGeoJSON(ST_ForcePolygonCW(d.geom), 9) AS geojson,
               ST_Area(d.geom::geography) / 1000.0 AS "areaDka"
        FROM p CROSS JOIN LATERAL ST_Dump(p.g) d
        ORDER BY p."name", p."id", d.path[1]`;
}

/**
 * МЗХ physical blocks (ФБ) for the СЕУ pack, as the client drew them on the
 * orthophoto map (#3629): the same per-part rows as the farm's, from the
 * outlines in `blocks` — a JSON array of `{ id, geometry }` (GeoJSON, WGS84).
 * Nothing is repaired; an outline PostGIS cannot read at all is invalid.
 */
export function seuBlocksPartsSql(blocks: ReadonlyArray<{ id: string; geometry: unknown }>): Prisma.Sql {
    return Prisma.sql`
        WITH b AS (
            SELECT x."id", ST_SetSRID(ST_GeomFromGeoJSON(x."geometry"::text), 4326) AS g
            FROM jsonb_to_recordset(${JSON.stringify(blocks)}::jsonb) AS x("id" text, "geometry" jsonb)
        )
        SELECT b."id" AS "parcelId", b."id" AS "name", substring(b."id" from '^(\d{5})') AS "ekatte",
               NULL::text AS "cadastralId",
               ST_IsValid(b.g) AS valid,
               CASE WHEN NOT ST_IsValid(b.g) THEN ST_IsValidReason(b.g) END AS reason,
               d.path[1] AS part,
               ST_NPoints(d.geom) AS "nPoints",
               ST_AsGeoJSON(ST_ForcePolygonCW(d.geom), 9) AS geojson,
               ST_Area(d.geom::geography) / 1000.0 AS "areaDka"
        FROM b CROSS JOIN LATERAL ST_Dump(b.g) d
        ORDER BY b."id", d.path[1]`;
}

/**
 * One parcel as «Риск» reads it from Sentinel-2 (#3585): its WGS84 bounding
 * box (for the scene search), and per UTM zone the outline plus the nine
 * cells of that box, all reprojected here so the pixel maths never touches a
 * projection. Zone 34 and 35 both, because a parcel near the boundary is
 * imaged in either. An invalid outline is made valid first, as the NDVI
 * months read does.
 */
export function parcelFootprintsSql(tenantId: string, parcelId: string): Prisma.Sql {
    return footprintsSql(Prisma.sql`
            SELECT CASE WHEN ST_IsValid("geometry") THEN "geometry"
                        ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END AS g
            FROM "Parcel"
            WHERE "id" = ${parcelId} AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL AND "geometry" IS NOT NULL`);
}

/**
 * A block's footprint for the briefing's satellite reading (#3594): the union
 * of its live parcels' outlines — the fields themselves, where Earth Engine's
 * reading took the block's whole bounding box, roads and neighbours included.
 */
export function locationFootprintsSql(tenantId: string, locationId: string): Prisma.Sql {
    return footprintsSql(Prisma.sql`
            SELECT ST_Union(CASE WHEN ST_IsValid("geometry") THEN "geometry"
                                 ELSE ST_CollectionExtract(ST_MakeValid("geometry"), 3) END) AS g
            FROM "Parcel"
            WHERE "locationId" = ${locationId} AND "tenantId" = ${tenantId}
              AND "deletedAt" IS NULL AND "geometry" IS NOT NULL
            HAVING count(*) > 0`);
}

/**
 * The outline `inner` yields (one row, column `g`), in both UTM zones, with
 * its nine WGS84 cells — and in lon/lat (`wgs84`), for the Earth Engine
 * fallback (owner 2026-12-19), which takes the outline as GeoJSON.
 */
function footprintsSql(inner: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`
        WITH p AS (${inner}), bb AS (
            SELECT g, ST_XMin(g) AS w, ST_YMin(g) AS s, ST_XMax(g) AS e, ST_YMax(g) AS n FROM p WHERE g IS NOT NULL
        ), cells AS (
            SELECT i, ST_MakeEnvelope(
                       w + (i % 3) * (e - w) / 3, n - (i / 3 + 1) * (n - s) / 3,
                       w + (i % 3 + 1) * (e - w) / 3, n - (i / 3) * (n - s) / 3, 4326) AS c
            FROM bb CROSS JOIN generate_series(0, 8) AS i
        )
        SELECT z.epsg, bb.w AS "west", bb.s AS "south", bb.e AS "east", bb.n AS "north",
               ST_AsGeoJSON(bb.g, 7) AS "wgs84",
               ST_AsGeoJSON(ST_Transform(bb.g, z.epsg), 3) AS "geojson",
               (SELECT json_agg(ST_AsGeoJSON(ST_Transform(cells.c, z.epsg), 3)::json ORDER BY cells.i) FROM cells) AS "cells"
        FROM bb CROSS JOIN (VALUES (32634), (32635)) AS z(epsg)`;
}

/**
 * The tenant's chosen parcels for a beekeepers' notice (#3620): each one's
 * name, crop, box and area, so the ФБ under it can be asked for and the
 * pieces measured. A parcel without an outline comes back with a NULL box —
 * it cannot be placed in a block, and the caller says so.
 */
export function epordParcelsSql(tenantId: string, parcelIds: readonly string[]): Prisma.Sql {
    return Prisma.sql`
        SELECT "id", "name", "displayName", "cropType",
               ST_XMin("geometry") AS "west", ST_YMin("geometry") AS "south",
               ST_XMax("geometry") AS "east", ST_YMax("geometry") AS "north",
               COALESCE(ST_Area("geometry"::geography), 0) AS "areaM2"
        FROM "Parcel"
        WHERE "tenantId" = ${tenantId}
          AND "deletedAt" IS NULL
          AND "id" = ANY(${parcelIds as string[]}::text[])`;
}

/**
 * Each chosen parcel's overlap with each ФБ, in square metres (#3620). The
 * blocks arrive as GeoJSON from МЗХ (`fetchOrthoBlocks`), passed as one JSON
 * array and expanded here, so the measuring is PostGIS's and on the sphere.
 * `ST_MakeValid` on both sides: a МЗХ block and a farmer-drawn outline are
 * both allowed to be slightly wrong, and an invalid ring would otherwise
 * abort the query rather than measure.
 */
export function epordPiecesSql(
    tenantId: string,
    parcelIds: readonly string[],
    blocks: ReadonlyArray<{ id: string; geojson: string }>,
): Prisma.Sql {
    return Prisma.sql`
        WITH b AS (
            SELECT x."id" AS "blockId",
                   ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(x."geojson"), 4326)) AS g
            FROM json_to_recordset(${JSON.stringify(blocks)}::json) AS x("id" text, "geojson" text)
        )
        SELECT p."id" AS "parcelId", b."blockId",
               ST_Area(ST_Intersection(ST_MakeValid(p."geometry"), b.g)::geography) AS "areaM2"
        FROM "Parcel" p
        JOIN b ON ST_Intersects(p."geometry", b.g)
        WHERE p."tenantId" = ${tenantId}
          AND p."deletedAt" IS NULL
          AND p."id" = ANY(${parcelIds as string[]}::text[])`;
}
