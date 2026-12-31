import { Prisma } from '@prisma/client';
import { stageLabelsOf } from '@/lib/agro/growth-stages';
import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';
import {
    repairedGeometrySql,
    reprojectedRepairedGeometrySql,
    probeCandidateSridSql,
    areaHectaresNonNullSql,
    asGeoJsonSql,
    simplifiedGeoJsonSql,
    displayGeoJsonSql,
    mvtTileSql,
    col,
    soilGridCellSql,
    parseGeometry,
    locationParcelBoundsSql,
    isValidGeometrySql,
    invalidGeometryIndicesSql,
    unionParcelsGeoJsonSql,
    splitParcelGeoJsonSql,
    centroidLonLatSql,
    pointOnSurfaceLonSql,
    pointOnSurfaceLatSql,
    iouAgainstColumnSql,
    intersectsColumnSql,
} from '@/lib/db/geo';
import type { ParsedParcel } from '@/lib/spatial/parse';
import { SUPPORTED_SOURCE_SRIDS, type SupportedSourceSrid } from '@/lib/spatial/parse';
import type { Geometry, Polygon, MultiPolygon, LineString } from 'geojson';
import type { SoilProfile } from '@/lib/soil/types';
import { env } from '@/env';

/**
 * Part A (PR2) — Bulgaria's WGS84 bounding envelope. The candidate-SRID probe
 * accepts the source CRS whose TRANSFORMED bounds land fully inside this box.
 * Deliberately generous (a few km of slack past the national border) so a
 * legitimate border parcel is never rejected, but far tighter than the globe:
 * a wrong CRS (7801 metres read as 32635, or vice-versa) transforms to a point
 * hundreds of km away — well outside this box — so exactly one candidate matches.
 */
export const BULGARIA_WGS84_ENVELOPE = {
    lonMin: 22.0,
    lonMax: 29.0,
    latMin: 41.0,
    latMax: 44.5,
} as const;

/** A parcel returned to the client — geometry serialized to GeoJSON. */
/**
 * A parcel as a map needs it and nothing more: who it is and where it is.
 *
 * Deliberately NOT a `Pick<ParcelGeo, …>`. `ParcelGeo` is what the LOCATION
 * map reads — soil, ownership, lease state, crop, area — and narrowing it by
 * `Pick` would tie this shape to that one, so adding a field there would widen
 * the task-map contract by accident. These two answer different questions and
 * are allowed to drift.
 */
/**
 * One crop a farm actually grows, with how much of it there is (#1740).
 *
 * `cropType` is returned VERBATIM and is not normalised. Two reasons, and the
 * second is the one that matters:
 *
 *   - `Parcel.cropType` is a free string. The picker writes a `CROP_OPTIONS`
 *     value, but a spatial or cadastre import stamps whatever the source file
 *     carried (`ParcelRepository.importParcels` trims it and validates nothing
 *     against `CROP_VALUES`). The dev seed alone carries `'Winter Wheat'`,
 *     which is off-catalogue.
 *   - `cropLabel` already defines what a client does with that: an
 *     off-catalogue value "has no key, so it renders verbatim — never hidden".
 *     That behaviour is deliberate and documented, and `Grass` is the recorded
 *     case of it showing its seam. Canonicalising here would quietly decide a
 *     vocabulary question that the catalogue owns.
 *
 * So a client groups and labels; this reports what is stored.
 */
export interface ParcelCropTotal {
    cropType: string;
    parcelCount: number;
    /** Hectares, summed. Null when no parcel of this crop has a measured area. */
    areaHaTotal: number | null;
    /** The crop's stages to choose from, as they are stored: «Братене (BBCH 21–29)» (#4123). */
    growthStages: string[];
}

/**
 * A parcel of one crop, with the block it sits in (#1740).
 *
 * `locationName` is not a convenience: two blocks can each hold a field named
 * «1», so without it a flat farm-wide list is ambiguous to the person ticking
 * boxes. Area stays in HECTARES, as stored — дка is a presentation unit and
 * the conversion belongs where the dot is placed, not here.
 */
export interface ParcelByCropGeo {
    id: string;
    name: string;
    cropType: string;
    areaHa: number | null;
    locationId: string;
    locationName: string;
    /** GeoJSON in WGS84, SIMPLIFIED for display. Null when the parcel has no outline. */
    geometry: Geometry | null;
}

export interface ParcelSummaryGeo {
    id: string;
    name: string;
    /**
     * GeoJSON in WGS84, SIMPLIFIED for display. **Null when the parcel has no
     * outline**, which is a normal state and not an error — a client keeps the
     * parcel and says it is not drawn, rather than dropping it, so its count
     * still agrees with the task's links.
     */
    geometry: Geometry | null;
}

export interface ParcelGeo {
    id: string;
    name: string;
    /** The farmer's nickname (#3169); null when none. The ДНЕВНИК keeps `name`. */
    displayName: string | null;
    cropType: string | null;
    areaHa: number | null;
    geometry: Geometry | null;
    properties: unknown;
    /** Cadastral identifier `EKATTE.masiv.parcel` (КАИС); null when not parsed. */
    cadastralId: string | null;
    /** 5-digit EKATTE settlement prefix of `cadastralId`; null when absent. */
    ekatte: string | null;
    /** Human soil label (modelled estimate); null until the fetch job runs. */
    soilType: string | null;
    /** Structured modelled soil profile; null while "soil pending". */
    soilJson: SoilProfile | null;
    /**
     * LEGAL-ENTITY owners of this parcel from the КАИС ownership register,
     * joined at read time on `cadastralId` (empty when unknown / not a company).
     * Physical persons are never stored, so never appear here.
     */
    companyOwners: ParcelCompanyOwner[];
    /** True when the parcel has an active lease (аренда/наем) — i.e. it's leased, not owned. */
    hasActiveLease: boolean;
    /**
     * When the last spatial import of this location did NOT contain this
     * parcel, and it was kept rather than deleted. Null when it was present —
     * or when the location has never been imported into, which is the same
     * thing to a reader: nothing to warn about.
     */
    absentFromImportAt: string | null;
}

/** A legal-entity owner surfaced on a parcel (КАИС „собственост ПИ"). */
export interface ParcelCompanyOwner {
    /** Legal-entity name (Община …, … ЕООД). */
    name: string;
    /** ЕИК / БУЛСТАТ. */
    eik: string;
    /** «вид на правото» — ownership right type, or null. */
    rightType: string | null;
    /** «вид на лицето» — subject kind (Община, ЕООД …), or null. */
    subjectKind: string | null;
}

/**
 * Parcel repository — the ONLY consumer of the geo helpers. All
 * geometry I/O is raw SQL (the `geometry` column is a Prisma
 * `Unsupported(...)`), built exclusively from `src/lib/db/geo.ts`
 * fragments and run via `$executeRaw` / `$queryRaw` inside a tenant
 * transaction (RLS-scoped). No `ST_*` text appears here — only the
 * typed fragments — so the geo-raw-sql-containment guardrail holds.
 */
export class ParcelRepository {
    /**
     * Add the freshly-parsed parcels to a Location (ADDITIVE import — the
     * location's existing parcels are KEPT; a re-import appends). Inserts each
     * one, writing geometry via ST_GeomFromGeoJSON and areaHa via ST_Area
     * (geography cast → hectares). Optionally stamps a default `cropType` on
     * every parcel (#7). Returns the created parcel ids. Per-parcel deletion is
     * a separate, explicit action (see the `deleteParcel` usecase).
     */
    /**
     * The IoU at or above which an incoming shape is the SAME FIELD as an
     * existing parcel, and therefore updates it in place instead of creating a
     * second one.
     *
     * 0.90, ruled by the owner against measured evidence — see the note on
     * `iouAgainstColumnSql`, which carries the perturbation table and the
     * reason this binds on the smallest field a farm has rather than the
     * average one.
     *
     * ── WHAT THE EVIDENCE IS, AND IS NOT ──
     *
     * It is calibrated against how much a RE-EXPORT moves the number, measured
     * by perturbing real field shapes. It is NOT calibrated against a real
     * re-import, because when it was measured (2026-09-26) no production farm
     * had ever re-imported: the true-pair population was EMPTY. Every number
     * behind this constant is therefore synthetic perturbation of genuine
     * geometry, not an observation of the thing it governs.
     *
     * That distinction is easy to lose once a number is in a docblock, so:
     * **the first real re-import is the first real data point.** If it lands
     * below 0.90 the constant should move, not the farmer's expectations.
     *
     * ── THE INSTRUMENT THAT WOULD TELL YOU ──
     *
     * `matched` / `created` / `flagged`, on the job result and in the audit
     * entry. A genuine re-import of a file a farm has imported before should
     * report mostly `matched`. One reporting mostly `created` means this
     * threshold is too HIGH — the same ground is being read as new fields, and
     * every one of them starts with no history while the originals get flagged
     * as absent.
     *
     * Nobody will go looking for that signal unless it is written down next to
     * the number it indicts, which is why it is here. (The observation is the
     * iOS session's.)
     */
    static readonly PARCEL_MATCH_IOU = 0.9;

    /**
     * Reconcile an import against a location's existing parcels.
     *
     * ── why this replaced a pure insert ──
     *
     * `addParcelsForLocation` only ever created rows, so re-importing a file
     * gave the location a SECOND copy of every field: the original kept all of
     * its crop seasons, weed observations and completed operation lines, and
     * the new duplicate had none. The farm saw two of each field, one of them
     * apparently empty. (Measured 2026-09-26: no production farm had ever
     * re-imported, so the defect was latent rather than active.)
     *
     * ── why UPDATE IN PLACE and not delete-and-recreate ──
     *
     * Everything meant by "history" is keyed on `parcelId` — crop seasons, weed
     * observations, and the completed field-operation lines the history
     * projection reads. A matched parcel that KEEPS ITS ROW AND ITS ID needs no
     * migration at all: overwrite the geometry and every child follows, because
     * nothing about the foreign key changed. Delete-and-recreate turns the same
     * requirement into a reassignment across three tables with a failure mode
     * on each, on a path that is already destructive.
     *
     * Nothing here deletes. Matched rows are updated, new shapes are inserted,
     * and existing rows the file does not contain are FLAGGED — which is also
     * what makes this safe to run twice.
     *
     * ── the one-to-one rule, which is load-bearing ──
     *
     * A previously matched row is excluded from later candidates (`claimed`).
     * Without that, two incoming shapes that both best-match one existing
     * parcel would both update it, and the second would overwrite the first —
     * silently losing a parcel from the import while reporting success. Two
     * overlapping shapes in one file is not hypothetical: it is what a file
     * containing both an old and a re-drawn boundary looks like.
     *
     * ── what a match overwrites, and what it deliberately does not ──
     *
     * Geometry, area and the import-sourced identifiers are replaced — that is
     * what an import is for. `name` is NOT: it is the field an operator renames
     * in the UI, and silently reverting an operator's edit on every re-import
     * is the same category of harm as losing their history. A name correction
     * made in the source file therefore does not land on an already-matched
     * parcel, which is a real cost and the reason this is written down rather
     * than assumed.
     */
    static async mergeParcelsForLocation(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        parcels: ParsedParcel[],
        cropType?: string | null,
        sourceSrid?: number,
    ): Promise<{ matchedIds: string[]; createdIds: string[]; flaggedCount: number }> {
        const importCrop = cropType && cropType.trim().length > 0 ? cropType.trim() : null;

        const matchedIds: string[] = [];
        const createdIds: string[] = [];
        /** Rows already claimed by an earlier shape in THIS file — see above. */
        const claimed = new Set<string>();

        for (const p of parcels) {
            const geomSql = sourceSrid
                ? reprojectedRepairedGeometrySql(p.geometry, sourceSrid)
                : repairedGeometrySql(p.geometry);

            // The best-overlapping unclaimed parcel in this location, if any.
            // `ST_Intersects` is the index-backed prefilter; the IoU itself
            // cannot use the GiST index, so without it this compares against
            // every parcel rather than the few that overlap at all.
            const excluded = claimed.size
                ? Prisma.sql`AND "id" NOT IN (${Prisma.join([...claimed])})`
                : Prisma.empty;
            const candidates = await db.$queryRaw<Array<{ id: string; iou: number | null }>>(
                Prisma.sql`SELECT "id", ${iouAgainstColumnSql(Prisma.sql`"geometry"`, geomSql)} AS iou
                    FROM "Parcel"
                    WHERE "locationId" = ${locationId}
                      AND "tenantId" = ${ctx.tenantId}
                      AND "deletedAt" IS NULL
                      AND "geometry" IS NOT NULL
                      ${excluded}
                      AND ${intersectsColumnSql(Prisma.sql`"geometry"`, geomSql)}
                    ORDER BY iou DESC NULLS LAST
                    LIMIT 1`,
            );

            const best = candidates[0];
            if (best && best.iou !== null && Number(best.iou) >= ParcelRepository.PARCEL_MATCH_IOU) {
                // SAME FIELD — keep the row, keep the id, keep every child.
                await db.parcel.update({
                    where: { id: best.id },
                    data: {
                        cadastralId: p.cadastralId ?? null,
                        ekatte: p.ekatte ?? null,
                        propertiesJson: (p.properties ?? {}) as Prisma.InputJsonValue,
                        ...(importCrop ? { cropType: importCrop } : {}),
                        // It is in this import, so it is no longer absent from one.
                        absentFromImportAt: null,
                    },
                });
                await db.$executeRaw(
                    Prisma.sql`UPDATE "Parcel"
                        SET "geometry" = ${geomSql},
                            "areaHa" = ${areaHectaresNonNullSql(geomSql)}
                        WHERE "id" = ${best.id} AND "tenantId" = ${ctx.tenantId}`,
                );
                claimed.add(best.id);
                matchedIds.push(best.id);
                continue;
            }

            // A shape this location has not seen — insert it.
            const row = await db.parcel.create({
                data: {
                    tenantId: ctx.tenantId,
                    locationId,
                    name: p.name,
                    cropType: importCrop,
                    cadastralId: p.cadastralId ?? null,
                    ekatte: p.ekatte ?? null,
                    propertiesJson: (p.properties ?? {}) as Prisma.InputJsonValue,
                },
                select: { id: true },
            });
            await db.$executeRaw(
                Prisma.sql`UPDATE "Parcel"
                    SET "geometry" = ${geomSql},
                        "areaHa" = ${areaHectaresNonNullSql(geomSql)}
                    WHERE "id" = ${row.id} AND "tenantId" = ${ctx.tenantId}`,
            );
            claimed.add(row.id);
            createdIds.push(row.id);
        }

        // Everything this file did NOT account for is kept and flagged. Not
        // deleted: losing a season's crop records for a field somebody left out
        // of an export is the outcome this whole change exists to prevent.
        const touched = [...matchedIds, ...createdIds];
        const flagged = await db.parcel.updateMany({
            where: {
                tenantId: ctx.tenantId,
                locationId,
                deletedAt: null,
                ...(touched.length ? { id: { notIn: touched } } : {}),
            },
            data: { absentFromImportAt: new Date() },
        });

        return { matchedIds, createdIds, flaggedCount: flagged.count };
    }

    /** The fields of a block that no import has left out. */
    static async idsNotMissing(db: PrismaTx, ctx: RequestContext, locationId: string): Promise<string[]> {
        const rows = await db.parcel.findMany({
            where: { tenantId: ctx.tenantId, locationId, deletedAt: null, absentFromImportAt: null },
            select: { id: true },
        });
        return rows.map((row) => row.id);
    }

    static async addParcelsForLocation(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        parcels: ParsedParcel[],
        cropType?: string | null,
        /**
         * Source SRID of `parcels[].geometry` when it is NOT WGS84 (Bulgarian
         * cadastre 7801 / 32635). When set, geometry + areaHa are computed
         * from the REPROJECTING fragment (`ST_Transform → 4326` before repair),
         * so `areaHa` derives from the SAME reprojected expression as the
         * stored geometry. Omit / undefined ⇒ geometry is already 4326.
         */
        sourceSrid?: number,
    ): Promise<string[]> {
        // A blank / whitespace-only default means "mixed — set later": leave
        // cropType null so it isn't stamped on every imported parcel (#7).
        const importCrop = cropType && cropType.trim().length > 0 ? cropType.trim() : null;

        const createdIds: string[] = [];
        for (const p of parcels) {
            // Create the row through Prisma so id/defaults are minted,
            // omitting the Unsupported geometry column…
            const row = await db.parcel.create({
                data: {
                    tenantId: ctx.tenantId,
                    locationId,
                    name: p.name,
                    cropType: importCrop,
                    cadastralId: p.cadastralId ?? null,
                    ekatte: p.ekatte ?? null,
                    propertiesJson: (p.properties ?? {}) as Prisma.InputJsonValue,
                },
                select: { id: true },
            });
            // …then stamp geometry + denormalized areaHa via the geo
            // fragments. areaHa is computed from the same geometry
            // expression so it lands in one statement — including, for a
            // cadastre import, the SAME reprojection (invariant: areaHa and
            // geometry share one expression).
            const geomSql = sourceSrid
                ? reprojectedRepairedGeometrySql(p.geometry, sourceSrid)
                : repairedGeometrySql(p.geometry);
            await db.$executeRaw(
                Prisma.sql`UPDATE "Parcel"
                    SET "geometry" = ${geomSql},
                        "areaHa" = ${areaHectaresNonNullSql(geomSql)}
                    WHERE "id" = ${row.id} AND "tenantId" = ${ctx.tenantId}`,
            );
            createdIds.push(row.id);
        }

        return createdIds;
    }

    /**
     * List a location's parcels with geometry serialized to GeoJSON.
     *
     * `simplifyTolerance` (degrees) opts into `ST_Simplify` on the export
     * read path — a 50-field location ships a fraction of the vertices for
     * display. Omit it (the default) for the exact geometry the sketch /
     * edit map and the area computation need.
     */
    static async listForLocation(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        opts: { simplifyTolerance?: number } = {},
    ): Promise<ParcelGeo[]> {
        const geojsonSql = opts.simplifyTolerance != null
            ? simplifiedGeoJsonSql(col('geometry'), opts.simplifyTolerance)
            : asGeoJsonSql(col('geometry'));
        // Centroid grid-cell match for read-time soil hydration (ST_* stays in
        // geo.ts). Correlated to the outer "Parcel" row inside the LATERAL.
        const soilCell = soilGridCellSql(Prisma.raw('"Parcel"."geometry"'));
        const rows = await db.$queryRaw<Array<{
            id: string;
            name: string;
            displayName: string | null;
            cropType: string | null;
            areaHa: string | null;
            geojson: string | null;
            propertiesJson: unknown;
            soilType: string | null;
            soilJson: unknown;
            cachedSoilJson: unknown;
            cadastralId: string | null;
            ekatte: string | null;
            ownersJson: unknown;
            hasActiveLease: boolean;
            absentFromImportAt: Date | null;
        }>>(
            Prisma.sql`SELECT "id", "name", "displayName", "cropType", "areaHa"::text AS "areaHa",
                    ${geojsonSql} AS "geojson", "propertiesJson", "soilType", "soilJson",
                    "cadastralId", "ekatte", "absentFromImportAt",
                    "ss"."cachedSoilJson", "own"."ownersJson",
                    EXISTS (
                        -- "leased" = an active (non-deleted, not-yet-ended) land-use
                        -- agreement exists. ParcelLease is tenant-scoped (RLS), and
                        -- the subquery re-asserts the tenant barrier.
                        SELECT 1 FROM "ParcelLease" "pl"
                        WHERE "pl"."parcelId" = "Parcel"."id"
                          AND "pl"."tenantId" = "Parcel"."tenantId"
                          AND "pl"."deletedAt" IS NULL
                          AND ("pl"."endDate" IS NULL OR "pl"."endDate" >= now())
                    ) AS "hasActiveLease"
                FROM "Parcel"
                LEFT JOIN LATERAL (
                    -- Read-time soil hydration. SoilSample is a GLOBAL open-data
                    -- cache (no tenantId / no RLS) keyed by the parcel centroid's
                    -- ~100 m grid cell — the SAME cell the async soil-fetch job
                    -- keys on (toE3 = round(deg × 1000); floor(x+0.5) matches JS
                    -- Math.round for Bulgaria's positive lon/lat). When a parcel's
                    -- own soilJson is still null (job not run yet) but its cell was
                    -- already sampled — a sibling parcel, a neighbouring field —
                    -- the profile resolves INSTANTLY from this indexed lookup
                    -- instead of waiting on the throttled (5/min) provider job.
                    SELECT "s"."dataJson" AS "cachedSoilJson"
                    FROM "SoilSample" "s"
                    WHERE "Parcel"."soilJson" IS NULL
                      AND "s"."provider" = ${env.SOIL_PROVIDER}
                      AND "s"."latE3" = ${soilCell.latE3}
                      AND "s"."lonE3" = ${soilCell.lonE3}
                    LIMIT 1
                ) "ss" ON true
                LEFT JOIN LATERAL (
                    -- Read-time legal-entity ownership. CadastreOwner is a GLOBAL
                    -- open-data cache (no tenantId / no RLS) keyed by cadastral
                    -- identifier; a parcel can have several co-owners, so aggregate
                    -- them into one JSON array. Physical persons are never stored.
                    SELECT json_agg(
                        json_build_object(
                            'name', "o"."name", 'eik', "o"."eik",
                            'rightType', NULLIF("o"."rightType", ''), 'subjectKind', "o"."subjectKind"
                        ) ORDER BY "o"."name"
                    ) AS "ownersJson"
                    FROM "CadastreOwner" "o"
                    WHERE "Parcel"."cadastralId" IS NOT NULL
                      AND "o"."cadastralId" = "Parcel"."cadastralId"
                ) "own" ON true
                WHERE "locationId" = ${locationId}
                  AND "tenantId" = ${ctx.tenantId}
                  AND "deletedAt" IS NULL
                ORDER BY "name" ASC`,
        );

        return rows.map((r) => {
            const cachedSoil = (r.cachedSoilJson ?? null) as SoilProfile | null;
            const soilJson = (r.soilJson ?? cachedSoil ?? null) as SoilProfile | null;
            return {
                id: r.id,
                name: r.name,
                displayName: r.displayName,
                cropType: r.cropType,
                areaHa: r.areaHa !== null ? Number(r.areaHa) : null,
                geometry: parseGeometry(r.geojson),
                properties: r.propertiesJson ?? null,
                // Derive the label from the cache too, matching the job's
                // `soilTypeLabel` (WRB group, else USDA texture class).
                soilType:
                    r.soilType ??
                    (cachedSoil ? (cachedSoil.wrbClass ?? cachedSoil.textureClass ?? null) : null),
                soilJson,
                cadastralId: r.cadastralId,
                ekatte: r.ekatte,
                companyOwners: (r.ownersJson ?? []) as ParcelCompanyOwner[],
                hasActiveLease: Boolean(r.hasActiveLease),
                absentFromImportAt: r.absentFromImportAt
                    ? r.absentFromImportAt.toISOString()
                    : null,
            };
        });
    }

    /**
     * Minimal summaries for a SET of parcel ids — `{ id, name, geometry }`.
     *
     * Separate from `listForLocation` rather than an option on it, because the
     * two answer different questions. That one is "what is in this location",
     * scoped by `locationId` and carrying the soil hydration, ownership join
     * and lease EXISTS the location map renders. This one is "draw these
     * specific parcels", reached from a TASK, where the map shows a name and an
     * outline and nothing else — so folding them together would make every
     * task map pay for two LATERAL joins and a subquery it never reads.
     *
     * Geometry is ALWAYS simplified: every caller of this method is
     * display-only. For an edit or area path use `listForLocation` with no
     * tolerance, which is the exact read.
     *
     * `ORDER BY "name", "id"` is contractual, not cosmetic (#1391): a client
     * renders a legend keyed on name, so an unstable order reshuffles it
     * between loads, and parcel names are not unique — the id breaks ties so
     * the order is total rather than merely mostly-stable.
     *
     * An empty `parcelIds` returns `[]` without touching the database: `IN ()`
     * is a syntax error in Postgres, so the guard is correctness and not just
     * a saved round trip.
     */
    /**
     * The parcel ids a FIELD_OPERATION's lines touch.
     *
     * Reads `OperationParcel` though it lives in `ParcelRepository`, because
     * the question is a parcel-set question — "which parcels does this job
     * cover" — and keeping it beside `listSummariesByIds` means the whole
     * task-to-parcels resolution is readable in one place.
     *
     * **Rows are per (parcel, product), NOT per parcel.** `OperationParcel`'s
     * own comment records why: a spray job writes a soil-nurturing fertilizer
     * line AND a treatment product line for the same parcel, with uniqueness
     * per product. So this returns DUPLICATES by design and the caller must
     * deduplicate — two products over three parcels is six rows covering three
     * parcels. `distinct` is deliberately not used here: it would hide the
     * shape from the caller, and a caller that then stopped deduplicating
     * would break silently the day a second source of ids was unioned in.
     *
     * `take` bounds a real worst case rather than a theoretical one: lines
     * multiply parcels BY products, so the ceiling is higher than a link list's
     * and 2000 is comfortably past a plausible job.
     */
    static async listOperationParcelIdsForTask(
        db: PrismaTx,
        ctx: RequestContext,
        taskId: string,
    ): Promise<string[]> {
        const rows = await db.operationParcel.findMany({
            where: { taskId, tenantId: ctx.tenantId },
            select: { parcelId: true },
            take: 2000,
        });
        return rows.map((r) => r.parcelId);
    }

    /**
     * The operation-line parcels of MANY tasks at once, as `(taskId, parcelId)`
     * pairs (#2474).
     *
     * Batched for the reason {@link WorkItemRepository.listParcelIdsByTasks}
     * is: a 200-row queue would otherwise be 200 reads, which D1 bans.
     *
     * **Returns DUPLICATE pairs by design**, like every other read of this
     * table: uniqueness is `@@unique([taskId, parcelId, productItemId])`, so a
     * job spraying two products on one parcel yields that pair twice. The
     * caller deduplicates — and must, because it unions these with the link
     * pairs where the same pair can appear from both sources.
     *
     * `take` bounds ROWS, which multiply tasks BY parcels BY products, so it
     * has to be the loosest of the three caps involved.
     */
    static async listOperationParcelIdsForTasks(
        db: PrismaTx,
        ctx: RequestContext,
        taskIds: readonly string[],
        take: number,
    ): Promise<Array<{ taskId: string; parcelId: string }>> {
        if (taskIds.length === 0) return [];
        return db.operationParcel.findMany({
            where: { tenantId: ctx.tenantId, taskId: { in: [...taskIds] } },
            select: { taskId: true, parcelId: true },
            take,
        });
    }

    /**
     * The INVERSE of {@link listOperationParcelIdsForTask}: every field
     * operation whose lines touch one parcel.
     *
     * Covered exactly by `@@index([tenantId, parcelId])`, which
     * `OperationParcel` already carries.
     *
     * **Returns DUPLICATES by design**, for the same reason its mirror does:
     * uniqueness is `@@unique([taskId, parcelId, productItemId])`, so one job
     * spraying two products on this parcel is two rows with the same `taskId`.
     * `distinct` is deliberately not used — it would hide the shape from the
     * caller, and a caller that then stopped deduplicating would break
     * silently the day a second source of ids was unioned in. That union is
     * `parcelTaskIds`, and it already exists.
     *
     * `take` bounds rows, not tasks, so it must be the looser of the two caps:
     * the row count is tasks MULTIPLIED by products per line.
     */
    static async listOperationTaskIdsForParcel(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
        take: number,
    ): Promise<string[]> {
        const rows = await db.operationParcel.findMany({
            where: { tenantId: ctx.tenantId, parcelId },
            select: { taskId: true },
            take,
        });
        return rows.map((r) => r.taskId);
    }

    /**
     * The crops this farm grows, farm-wide, with parcel counts and total area
     * (#1740 step 2).
     *
     * Parcels with no crop are EXCLUDED rather than grouped under a null key:
     * the question this answers is "which crop did you treat", and "no crop" is
     * not an answer to it. A parcel with no crop is still reachable through the
     * per-block list, so nothing becomes invisible.
     *
     * `ORDER BY "cropType"` is total already — the GROUP BY makes it unique —
     * so no tiebreak is needed here, unlike the parcel list below.
     */
    static async listTenantCropTotals(
        db: PrismaTx,
        ctx: RequestContext,
    ): Promise<ParcelCropTotal[]> {
        const rows = await db.$queryRaw<Array<{
            cropType: string;
            parcelCount: bigint;
            areaHaTotal: string | null;
        }>>(
            Prisma.sql`SELECT "cropType",
                    COUNT(*) AS "parcelCount",
                    SUM("areaHa")::text AS "areaHaTotal"
                FROM "Parcel"
                WHERE "tenantId" = ${ctx.tenantId}
                  AND "deletedAt" IS NULL
                  AND "cropType" IS NOT NULL
                  AND btrim("cropType") <> ''
                GROUP BY "cropType"
                ORDER BY "cropType" ASC`,
        );

        return rows.map((r) => ({
            cropType: r.cropType,
            // COUNT(*) arrives as a bigint; a farm's parcel count is nowhere
            // near the safe-integer ceiling, and returning a bigint would not
            // survive JSON.
            parcelCount: Number(r.parcelCount),
            areaHaTotal: r.areaHaTotal == null ? null : Number(r.areaHaTotal),
            growthStages: stageLabelsOf(r.cropType),
        }));
    }

    /**
     * The parcels of ONE crop, farm-wide, with their block and an outline
     * (#1740 step 2).
     *
     * A third question, and so a third method rather than an option on either
     * neighbour. `listForLocation` answers "what is in this location" and pays
     * for soil hydration, an ownership join and a lease `EXISTS`;
     * `listSummariesByIds` answers "draw these specific parcels" and
     * deliberately carries none of that. This one is scoped by CROP across every
     * block, and needs `areaHa` and the block name, which neither returns. An
     * option on either would make its existing callers pay for columns they
     * never read.
     *
     * Matching is case-insensitive, because `cropType` is a free string that an
     * import can stamp (see `ParcelCropTotal`) and a client that round-trips a
     * value from `listTenantCropTotals` should get the parcels back even if the
     * stored rows disagree about case among themselves.
     *
     * Geometry is ALWAYS simplified: this list draws a picker's map. For an edit
     * or area path use `listForLocation` with no tolerance, which is the exact
     * read.
     *
     * `ORDER BY "name", "id"` is contractual, not cosmetic (#1391), for the same
     * reason it is on `listSummariesByIds`: a client renders a list keyed on
     * name, parcel names are NOT unique, and the id breaks ties so the order is
     * total rather than merely mostly-stable. Here it also bounds WHICH rows a
     * capped read returns, so without it a parcel could appear in one request
     * and vanish from the next with nothing changed.
     */
    static async listTenantParcelsByCrop(
        db: PrismaTx,
        ctx: RequestContext,
        cropType: string,
        opts: { simplifyTolerance?: number; take?: number } = {},
    ): Promise<ParcelByCropGeo[]> {
        const needle = cropType.trim();
        if (needle.length === 0) return [];

        const geojsonSql = displayGeoJsonSql(Prisma.raw('"Parcel"."geometry"'), opts.simplifyTolerance);
        const take = opts.take ?? 5000;

        const rows = await db.$queryRaw<Array<{
            id: string;
            name: string;
            displayName: string | null;
            cropType: string;
            areaHa: string | null;
            locationId: string;
            locationName: string;
            geojson: string | null;
        }>>(
            Prisma.sql`SELECT "Parcel"."id", "Parcel"."name", "Parcel"."displayName", "Parcel"."cropType",
                    "Parcel"."areaHa"::text AS "areaHa",
                    "Location"."id" AS "locationId", "Location"."name" AS "locationName",
                    ${geojsonSql} AS "geojson"
                FROM "Parcel"
                JOIN "Location" ON "Location"."id" = "Parcel"."locationId"
                    AND "Location"."tenantId" = "Parcel"."tenantId"
                WHERE "Parcel"."tenantId" = ${ctx.tenantId}
                  AND "Parcel"."deletedAt" IS NULL
                  AND lower(btrim("Parcel"."cropType")) = lower(${needle})
                ORDER BY "Parcel"."name" ASC, "Parcel"."id" ASC
                LIMIT ${take}`,
        );

        return rows.map((r) => ({
            id: r.id,
            name: r.name,
            displayName: r.displayName,
            cropType: r.cropType,
            areaHa: r.areaHa == null ? null : Number(r.areaHa),
            locationId: r.locationId,
            locationName: r.locationName,
            geometry: parseGeometry(r.geojson),
        }));
    }

    static async listSummariesByIds(
        db: PrismaTx,
        ctx: RequestContext,
        parcelIds: readonly string[],
        opts: { simplifyTolerance?: number } = {},
    ): Promise<ParcelSummaryGeo[]> {
        if (parcelIds.length === 0) return [];

        const geojsonSql = displayGeoJsonSql(col('geometry'), opts.simplifyTolerance);
        const rows = await db.$queryRaw<Array<{
            id: string;
            name: string;
            geojson: string | null;
        }>>(
            Prisma.sql`SELECT "id", "name", ${geojsonSql} AS "geojson"
                FROM "Parcel"
                WHERE "id" IN (${Prisma.join(parcelIds)})
                  AND "tenantId" = ${ctx.tenantId}
                  AND "deletedAt" IS NULL
                ORDER BY "name" ASC, "id" ASC`,
        );

        return rows.map((r) => ({
            id: r.id,
            name: r.name,
            geometry: parseGeometry(r.geojson),
        }));
    }


    /**
     * Render a location's parcels as a Mapbox Vector Tile (the binary
     * protobuf the map's vector source consumes) for the z/x/y tile.
     * Tenant- + location-scoped via the geo fragment; returns an empty
     * buffer when no parcel touches the tile (the route answers 204).
     */
    static async mvtForTile(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        z: number,
        x: number,
        y: number,
    ): Promise<Buffer> {
        const rows = await db.$queryRaw<Array<{ mvt: Uint8Array | null }>>(
            mvtTileSql(z, x, y, locationId, ctx.tenantId),
        );
        const mvt = rows[0]?.mvt;
        // The pg adapter returns `bytea` as a Uint8Array, not a Node Buffer
        // — normalise (Buffer.from copies the view) so the return type is
        // exact and the route streams a real Buffer.
        return mvt ? Buffer.from(mvt) : Buffer.alloc(0);
    }

    /** Count a location's (non-deleted) parcels. */
    /**
     * Parcel ids + names for a location, BOUNDED — #2631.
     *
     * Deliberately not `listForLocation`, which returns `ParcelGeo` with
     * geometry GeoJSON, owners and soil per row. The batch risk aggregate
     * needs an id and a name to label a result, and pulling geometry for
     * every parcel to discard it would be the expensive half of the query it
     * is trying to avoid.
     *
     * `take` is required rather than defaulted: the caller bounds how many
     * parcels it will analyse, and a silent default here would decide that
     * for it. Pair it with `countForLocation` so a partial answer can report
     * its own denominator.
     */
    static async listIdsForLocation(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        take: number,
    ): Promise<Array<{ id: string; name: string }>> {
        return db.parcel.findMany({
            where: { tenantId: ctx.tenantId, locationId, deletedAt: null },
            select: { id: true, name: true },
            // `[name, id]`, never `name` alone — #1742's rule, and this read
            // is the shape its guard exists for. Parcel names are NOT unique
            // and Postgres gives no stability guarantee for rows that tie, so
            // with a non-total order WHICH parcels come back under `take` is
            // unstable: a farmer asking the same question twice would get a
            // different subset analysed, with nothing having changed.
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take,
        });
    }

    static async countForLocation(db: PrismaTx, ctx: RequestContext, locationId: string): Promise<number> {
        return db.parcel.count({ where: { locationId, tenantId: ctx.tenantId, deletedAt: null } });
    }

    /**
     * Create ONE parcel from a hand-drawn polygon. Mirrors the inner
     * loop of `addParcelsForLocation`: mint the row via Prisma (omitting the
     * Unsupported geometry column), then stamp geometry + denormalized
     * areaHa via the geo fragments. Returns the id + computed areaHa.
     */
    static async createOne(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        input: { name: string; cropType?: string | null; geometry: Polygon | MultiPolygon },
    ): Promise<{ id: string; areaHa: number | null }> {
        const row = await db.parcel.create({
            data: {
                tenantId: ctx.tenantId,
                locationId,
                name: input.name,
                cropType: input.cropType ?? null,
            },
            select: { id: true },
        });
        await db.$executeRaw(
            Prisma.sql`UPDATE "Parcel"
                SET "geometry" = ${repairedGeometrySql(input.geometry)},
                    "areaHa" = ${areaHectaresNonNullSql(repairedGeometrySql(input.geometry))}
                WHERE "id" = ${row.id} AND "tenantId" = ${ctx.tenantId}`,
        );
        return { id: row.id, areaHa: await ParcelRepository.areaHaFor(db, ctx, row.id) };
    }

    /** The answer `createOne` gave, read again. Null once the parcel is deleted. */
    static async createdOne(
        db: PrismaTx,
        ctx: RequestContext,
        id: string,
    ): Promise<{ id: string; areaHa: number | null } | null> {
        const row = await db.parcel.findFirst({
            where: { id, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        return row && { id: row.id, areaHa: await ParcelRepository.areaHaFor(db, ctx, row.id) };
    }

    /**
     * Update a single parcel's scalars and/or its geometry (re-derives
     * areaHa from the new geometry). Geometry edits come from the in-map
     * vertex editor. Tenant-scoped; returns the (possibly new) areaHa.
     */
    static async updateOne(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
        input: {
            name?: string;
            displayName?: string | null;
            cropType?: string | null;
            cadastralId?: string | null;
            ekatte?: string | null;
            landDistrict?: string | null;
            locality?: string | null;
            produceStore?: string | null;
            geometry?: Polygon | MultiPolygon;
        },
    ): Promise<{ areaHa: number | null }> {
        const scalar: Prisma.ParcelUpdateInput = {};
        if (input.name !== undefined) scalar.name = input.name;
        if (input.displayName !== undefined) scalar.displayName = input.displayName;
        if (input.cropType !== undefined) scalar.cropType = input.cropType;
        if (input.cadastralId !== undefined) scalar.cadastralId = input.cadastralId;
        if (input.ekatte !== undefined) scalar.ekatte = input.ekatte;
        if (input.landDistrict !== undefined) scalar.landDistrict = input.landDistrict;
        if (input.locality !== undefined) scalar.locality = input.locality;
        if (input.produceStore !== undefined) scalar.produceStore = input.produceStore;
        if (Object.keys(scalar).length > 0) {
            await db.parcel.update({ where: { id: parcelId }, data: scalar });
        }
        if (input.geometry) {
            await db.$executeRaw(
                Prisma.sql`UPDATE "Parcel"
                    SET "geometry" = ${repairedGeometrySql(input.geometry)},
                        "areaHa" = ${areaHectaresNonNullSql(repairedGeometrySql(input.geometry))}
                    WHERE "id" = ${parcelId} AND "tenantId" = ${ctx.tenantId}`,
            );
        }
        return { areaHa: await ParcelRepository.areaHaFor(db, ctx, parcelId) };
    }

    /** Soft-delete a parcel (history-preserving; mirrors the entity trio). */
    static async softDeleteOne(db: PrismaTx, ctx: RequestContext, parcelId: string): Promise<void> {
        await db.parcel.update({
            where: { id: parcelId },
            data: { deletedAt: new Date(), deletedByUserId: ctx.userId ?? null },
        });
    }

    /**
     * Topology check for a hand-drawn polygon (rejects self-intersections
     * before they become a meaningless areaHa). Runs `ST_IsValid` via the
     * geo helper so the `ST_*` stays contained in geo.ts.
     */
    static async isValidGeometry(db: PrismaTx, geometry: Polygon | MultiPolygon): Promise<boolean> {
        const rows = await db.$queryRaw<Array<{ valid: boolean }>>(
            Prisma.sql`SELECT ${isValidGeometrySql(geometry)} AS "valid"`,
        );
        return rows[0]?.valid === true;
    }

    /**
     * Of the freshly-parsed parcels, return the NAMES of those whose
     * geometry is NOT topologically valid (self-intersecting rings,
     * malformed polygons). Runs ONE batched `ST_IsValid` query (no
     * N+1) over every parcel's geometry. The spatial-import job rejects
     * the whole import when this is non-empty, so a pathological polygon
     * never reaches `addParcelsForLocation` — where `ST_GeomFromGeoJSON`
     * would happily accept it and then yield a meaningless `ST_Area`.
     *
     * No tenant/location scope: the geometries here are the in-memory
     * parsed payload, not persisted rows, so there is nothing to leak —
     * they're validated BEFORE the first write.
     */
    static async findInvalidGeometryNames(
        db: PrismaTx,
        parcels: ReadonlyArray<ParsedParcel>,
    ): Promise<string[]> {
        if (parcels.length === 0) return [];
        const rows = await db.$queryRaw<Array<{ idx: number }>>(
            invalidGeometryIndicesSql(parcels.map((p) => p.geometry)),
        );
        return rows.map((r) => {
            const i = Number(r.idx);
            return parcels[i]?.name ?? `Parcel ${i + 1}`;
        });
    }

    /**
     * Part A (PR2) — PROBE the source CRS of a prj-less projected-metre import.
     * When the parser flags `sourceCrs: 'projected-candidate'` (Bulgarian metre
     * bounds, but no `.prj` to resolve 7801 vs 32635), transform a bounded
     * SAMPLE of the parcels from each candidate SRID to WGS84 in ONE round-trip
     * and pick the candidate whose transformed bounds land INSIDE Bulgaria's
     * envelope. Returns the winning SRID, or `null` when zero or MORE THAN ONE
     * candidate matches (ambiguous — the caller rejects with an actionable
     * error). Disambiguation is by REPROJECTED position only, never raw metre
     * magnitude (7801 and 32635 overlap by magnitude over Bulgaria).
     *
     * No tenant/location scope: the geometries are the in-memory parsed
     * payload, validated BEFORE the first write — nothing to leak.
     */
    static async probeSourceSrid(
        db: PrismaTx,
        parcels: ReadonlyArray<ParsedParcel>,
        candidates: readonly SupportedSourceSrid[] = SUPPORTED_SOURCE_SRIDS,
    ): Promise<SupportedSourceSrid | null> {
        if (parcels.length === 0 || candidates.length === 0) return null;
        // Bound the probe cost: a handful of parcels pins the transformed bbox
        // just as well as thousands (an import is one contiguous cadastral area).
        const sample = parcels.slice(0, 16).map((p) => p.geometry);
        const rows = await db.$queryRaw<Array<{
            srid: number;
            xmin: number | null;
            ymin: number | null;
            xmax: number | null;
            ymax: number | null;
        }>>(probeCandidateSridSql(sample, candidates));

        const env = BULGARIA_WGS84_ENVELOPE;
        const matches = rows.filter((r) => {
            if (r.xmin === null || r.ymin === null || r.xmax === null || r.ymax === null) return false;
            const w = Number(r.xmin), s = Number(r.ymin), e = Number(r.xmax), n = Number(r.ymax);
            return (
                w >= env.lonMin && e <= env.lonMax &&
                s >= env.latMin && n <= env.latMax
            );
        });
        if (matches.length !== 1) return null;
        const srid = Number(matches[0].srid) as SupportedSourceSrid;
        return SUPPORTED_SOURCE_SRIDS.includes(srid) ? srid : null;
    }

    /**
     * Geometric UNION of the given parcels (a MERGE), as a single
     * MultiPolygon — or null when no matching parcel has geometry. The
     * query is tenant- AND location-scoped (geo.ts), so it can never union
     * across a tenant or field. The caller validates the ids belong to the
     * location first, persists the union via `createOne`, then soft-deletes
     * the originals.
     */
    static async unionForLocation(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        parcelIds: string[],
    ): Promise<MultiPolygon | null> {
        const rows = await db.$queryRaw<Array<{ geojson: string | null }>>(
            unionParcelsGeoJsonSql(locationId, ctx.tenantId, parcelIds),
        );
        const g = parseGeometry(rows[0]?.geojson ?? null);
        if (g && (g.type === 'MultiPolygon' || g.type === 'Polygon')) {
            return g as MultiPolygon;
        }
        return null;
    }

    /**
     * SPLIT a parcel along a LineString blade into its polygonal pieces.
     * Returns one geometry per piece (empty/single when the blade did not
     * divide the parcel — the caller rejects `< 2`). Tenant-scoped on the
     * source parcel via geo.ts.
     */
    static async splitOne(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
        line: LineString,
    ): Promise<Array<Polygon | MultiPolygon>> {
        const rows = await db.$queryRaw<Array<{ geojson: string | null }>>(
            splitParcelGeoJsonSql(parcelId, ctx.tenantId, line),
        );
        const pieces: Array<Polygon | MultiPolygon> = [];
        for (const r of rows) {
            const g = parseGeometry(r.geojson);
            if (g && (g.type === 'Polygon' || g.type === 'MultiPolygon')) {
                pieces.push(g);
            }
        }
        return pieces;
    }

    /** Fetch one parcel's identity (ownership/location lookup). Tenant-scoped. */
    static async getOne(db: PrismaTx, ctx: RequestContext, parcelId: string) {
        return db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, name: true, locationId: true },
        });
    }

    /**
     * WGS84 centroid (lon/lat) of a parcel's geometry, for the soil-fetch
     * lookup. Tenant-scoped; the `ST_Centroid` lives in geo.ts. Returns
     * null when the parcel is missing or has no geometry (caller treats
     * that as "no centroid, skip" — never throws / blocks).
     */
    /**
     * Every parcel of one location, with a representative interior point.
     *
     * ST_PointOnSurface, NOT ST_Centroid: `Parcel.geometry` is a
     * MultiPolygon, and a parcel split by a road or track is two
     * polygons whose centroid lands BETWEEN them — on the road, in
     * whatever field lies opposite. PointOnSurface is guaranteed to sit
     * on the geometry, which is what "where is this parcel" has to mean
     * when the answer becomes a marker.
     *
     * ONE query for the whole location (the D1 guardrail bans a read per
     * parcel), bounded by `take`, and filtered on tenantId IN THE SQL on
     * top of RLS — raw SQL bypasses Prisma's tenantId filtering entirely,
     * so the predicate here is load-bearing rather than belt-and-braces.
     *
     * Parcels with NULL geometry are returned too, with null lon/lat, so
     * the caller can count them rather than silently dropping them.
     */
    static async listForOverview(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        take = 2000,
    ): Promise<Array<{
        id: string;
        name: string;
        key: string | null;
        areaHa: string | null;
        cropType: string | null;
        lon: number | null;
        lat: number | null;
    }>> {
        const rows = await db.$queryRaw<Array<{
            id: string;
            name: string;
            key: string | null;
            areaHa: string | null;
            cropType: string | null;
            lon: number | null;
            lat: number | null;
        }>>(
            Prisma.sql`SELECT "id", "name", "key", "areaHa"::text AS "areaHa", "cropType",
                    CASE WHEN ${col('geometry')} IS NULL THEN NULL
                         ELSE ${pointOnSurfaceLonSql(col('geometry'))} END AS "lon",
                    CASE WHEN ${col('geometry')} IS NULL THEN NULL
                         ELSE ${pointOnSurfaceLatSql(col('geometry'))} END AS "lat"
                FROM "Parcel"
                WHERE "locationId" = ${locationId}
                  AND "tenantId" = ${ctx.tenantId}
                  AND "deletedAt" IS NULL
                ORDER BY "name" ASC
                LIMIT ${take}`,
        );
        return rows;
    }

    static async centroidLonLat(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
    ): Promise<{ lon: number; lat: number } | null> {
        const rows = await db.$queryRaw<Array<{ lon: number | null; lat: number | null }>>(
            Prisma.sql`SELECT ${centroidLonLatSql(col('geometry'))} FROM "Parcel"
                WHERE "id" = ${parcelId} AND "tenantId" = ${ctx.tenantId}
                  AND "deletedAt" IS NULL AND ${col('geometry')} IS NOT NULL`,
        );
        const r = rows[0];
        if (!r || r.lon === null || r.lat === null) return null;
        return { lon: Number(r.lon), lat: Number(r.lat) };
    }

    /**
     * A single parcel's geometry as GeoJSON (#13) — the exact polygon fed to
     * the Earth-Engine per-parcel reduce. Tenant-scoped; returns null when the
     * parcel is missing or has no geometry (caller degrades to "no reading").
     */
    static async geometryForParcel(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
    ): Promise<Geometry | null> {
        const rows = await db.$queryRaw<Array<{ geojson: string | null }>>(
            Prisma.sql`SELECT ${asGeoJsonSql(col('geometry'))} AS "geojson" FROM "Parcel"
                WHERE "id" = ${parcelId} AND "tenantId" = ${ctx.tenantId}
                  AND "deletedAt" IS NULL AND ${col('geometry')} IS NOT NULL`,
        );
        const raw = rows[0]?.geojson ?? null;
        return raw ? (parseGeometry(raw) as Geometry) : null;
    }

    /**
     * One parcel's STORED satellite readings from `from` onward, oldest first,
     * with the coverage watermark that says what has actually been asked about
     * — #2837.
     *
     * The watermark comes back in the SAME call as the readings, because the
     * two are read together on every history request and the question is one
     * question: "what do we have, and what have we already looked for". Two
     * calls would also be two round trips inside the transaction the caller
     * holds.
     *
     * `null` for the parcel means it does not exist for this tenant, which the
     * caller turns into `PARCEL_NOT_FOUND`. An EXISTING parcel with no
     * readings comes back as an empty array with both watermark ends null —
     * distinguishable, and the distinction matters: the second case is a cold
     * parcel to backfill, the first is a 404.
     */
    static async storedIndexReadings(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
        from: Date,
    ): Promise<{
        coveredFrom: Date | null;
        coveredThrough: Date | null;
        /** Which `SCENE_SELECTION_VERSION` searched that window. */
        coveredAlgo: number | null;
        readings: Array<{ acquiredOn: Date; ndvi: number | null; ndmi: number | null }>;
    } | null> {
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: {
                id: true,
                indexReadingsFrom: true,
                indexReadingsThrough: true,
                indexReadingsAlgo: true,
            },
        });
        if (!parcel) return null;

        const readings = await db.parcelIndexReading.findMany({
            where: { tenantId: ctx.tenantId, parcelId, acquiredOn: { gte: from } },
            select: { acquiredOn: true, ndvi: true, ndmi: true },
            orderBy: { acquiredOn: 'asc' },
            // Bounded by the caller's window (at most HISTORY_MAX_DAYS days of
            // ~5-day revisits from two orbits), and `take` keeps a corrupt
            // watermark from turning into an unbounded read.
            take: 400,
        });

        return {
            coveredFrom: parcel.indexReadingsFrom,
            coveredThrough: parcel.indexReadingsThrough,
            coveredAlgo: parcel.indexReadingsAlgo,
            readings,
        };
    }

    /**
     * Store the readings for a set of acquisition dates and widen the parcel's
     * coverage watermark — #2837.
     *
     * ## Upsert, because a pass can be recomputed
     *
     * The unique is `(tenantId, parcelId, acquiredOn)`, so re-running a window
     * that overlaps stored days REPLACES those days rather than appending a
     * second reading the chart would draw twice. A fresh computation wins over
     * a stored one: both come from the same algorithm on the same imagery, so
     * a disagreement means the archive was reprocessed and the newer answer is
     * the better one.
     *
     * ## The watermark is widened only by what was actually ASKED
     *
     * `coveredFrom`/`coveredThrough` are passed in by the caller, which knows
     * which ranges it put to Earth Engine and whether every one of them
     * SUCCEEDED. Widening it on a partial failure would record a gap as
     * searched, and nothing would ever go back for it.
     *
     * A write per iteration is deliberate and bounded: at most one row per
     * acquisition day in the window. Layer D1 flags reads in loops, not
     * writes, and there is no read here.
     */
    static async storeIndexReadings(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
        readings: ReadonlyArray<{ acquiredOn: Date; ndvi: number | null; ndmi: number | null }>,
        coverage: { from: Date; through: Date; algo: number } | null,
    ): Promise<void> {
        // A NEW scene-selection version replaces the old readings rather than
        // mixing with them (#3585): a pass the previous rules kept and these
        // rules drop would otherwise stay on the chart for ever, because
        // nothing re-writes a date the new rules never produce. Only on a
        // fully covered store — a partial one keeps the old rows on screen
        // until a complete read can replace them.
        if (coverage) {
            const current = await db.parcel.findFirst({
                where: { id: parcelId, tenantId: ctx.tenantId },
                select: { indexReadingsAlgo: true },
            });
            if (current && current.indexReadingsAlgo !== coverage.algo) {
                await db.parcelIndexReading.deleteMany({ where: { tenantId: ctx.tenantId, parcelId } });
            }
        }
        for (const r of readings) {
            await db.parcelIndexReading.upsert({
                where: {
                    tenantId_parcelId_acquiredOn: {
                        tenantId: ctx.tenantId,
                        parcelId,
                        acquiredOn: r.acquiredOn,
                    },
                },
                create: {
                    tenantId: ctx.tenantId,
                    parcelId,
                    acquiredOn: r.acquiredOn,
                    ndvi: r.ndvi,
                    ndmi: r.ndmi,
                },
                update: { ndvi: r.ndvi, ndmi: r.ndmi },
            });
        }

        if (!coverage) return;

        // `updateMany` with the tenant in the WHERE rather than `update` by id:
        // the same defence-in-depth every write on this repository uses, and it
        // keeps a wrong parcelId a no-op instead of a cross-farm write.
        //
        // The widening is a MONOTONIC union — `LEAST`/`GREATEST` against what
        // is already stored — so two concurrent requests for different windows
        // cannot narrow each other's coverage. Expressed in SQL because Prisma
        // has no "set to the min of this and the current value".
        //
        // The union is only valid WITHIN one scene-selection version, so the
        // `LEAST`/`GREATEST` apply against the stored window only while the
        // stored algo matches; on a mismatch the window is REPLACED by what
        // this call searched. Unioning across versions would produce a window
        // no single set of rules ever covered — the precise failure the
        // version exists to prevent.
        await db.$executeRaw`
            UPDATE "Parcel"
               SET "indexReadingsFrom" = CASE WHEN "indexReadingsAlgo" = ${coverage.algo}
                       THEN LEAST(COALESCE("indexReadingsFrom", ${coverage.from}::date), ${coverage.from}::date)
                       ELSE ${coverage.from}::date END,
                   "indexReadingsThrough" = CASE WHEN "indexReadingsAlgo" = ${coverage.algo}
                       THEN GREATEST(COALESCE("indexReadingsThrough", ${coverage.through}::date), ${coverage.through}::date)
                       ELSE ${coverage.through}::date END,
                   "indexReadingsAlgo" = ${coverage.algo}
             WHERE "id" = ${parcelId} AND "tenantId" = ${ctx.tenantId} AND "deletedAt" IS NULL`;
    }

    /** Read back the denormalized areaHa for a parcel (post-write). */
    private static async areaHaFor(db: PrismaTx, ctx: RequestContext, parcelId: string): Promise<number | null> {
        const rows = await db.parcel.findMany({
            where: { id: parcelId, tenantId: ctx.tenantId },
            select: { areaHa: true },
            take: 1,
        });
        const a = rows[0]?.areaHa ?? null;
        return a !== null ? Number(a) : null;
    }

    /**
     * Recompute a location's WGS84 bounding box from its current parcels
     * (after a draw / edit / delete). Returns `[w, s, e, n]` or null when
     * the location has no parcels with geometry. The `ST_*` lives in
     * geo.ts (locationParcelBoundsSql).
     */
    static async boundsForLocation(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
    ): Promise<[number, number, number, number] | null> {
        const rows = await db.$queryRaw<Array<{ xmin: number; ymin: number; xmax: number; ymax: number }>>(
            locationParcelBoundsSql(locationId, ctx.tenantId),
        );
        if (!rows.length || rows[0].xmin === null) return null;
        const { xmin, ymin, xmax, ymax } = rows[0];
        return [Number(xmin), Number(ymin), Number(xmax), Number(ymax)];
    }

    /**
     * Of the supplied ids, return those that are real, non-deleted
     * parcels of this location (used to validate a field-operation's
     * parcel selection). Tenant-scoped.
     */
    static async validIdsForLocation(
        db: PrismaTx,
        ctx: RequestContext,
        locationId: string,
        ids: string[],
    ): Promise<Set<string>> {
        if (ids.length === 0) return new Set();
        const rows = await db.parcel.findMany({
            where: { id: { in: ids }, locationId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        return new Set(rows.map((r) => r.id));
    }
}
