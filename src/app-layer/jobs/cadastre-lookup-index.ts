/**
 * Cadastre lookup index — one settlement's КАИС archive, parsed once (#3307).
 *
 * Queued by the lookup (`GET …/cadastre/parcels/lookup`) for a settlement it
 * has no fresh index for, deduplicated by ЕКАТТЕ, so concurrent lookups never
 * queue two. The job:
 *
 *   1. resolves the settlement's «поземлени имоти» archive through the
 *      IMPORT's code (`resolveCadastreArchive`): cache-first from a fresh
 *      `CadastreArchive` row, otherwise one walk + download from КАИС
 *      OpenData with the client's existing timeouts, size cap and walk budget;
 *   2. parses it with the import's parser and keeps the parcels a lookup of
 *      this settlement can ask for (`selectSettlementParcels`);
 *   3. resolves the source CRS the way the import does (the `.prj`, else the
 *      PostGIS probe) and reprojects every outline to WGS84 through the
 *      import's own fragment, in batches;
 *   4. REPLACES the settlement's `CadastreLookupParcel` rows and upserts its
 *      `CadastreLookupSettlement` marker in ONE transaction, so a lookup sees
 *      the old index or the new one, never half of either.
 *
 * Outcomes the lookup reads:
 *   - indexed — ids answer from the rows: a feature, or a definite `notFound`;
 *   - absent  — the walk completed and КАИС has no such settlement (or no
 *     land-parcels archive for it): a marker with `absent`, so its ids are
 *     `notFound` for a day without walking the portal again;
 *   - failed  — anything else: the settlement goes into the short negative
 *     cache and its ids are `unavailable`, never `notFound`. An archive that
 *     exists and yields no parcel of this settlement is a failure too — that
 *     is a reading problem, not an empty settlement. (A parcel that IS there
 *     with an outline PostGIS cannot make usable is not a failure of the
 *     settlement: its row is stored without geometry, and that one id is
 *     answered `unavailable`.)
 *
 * Whatever happens, the in-flight claim is released in `finally`.
 *
 * No tenant: the index is global open data, like `CadastreArchive`, and the
 * payload carries nothing but the ЕКАТТЕ.
 *
 * @module app-layer/jobs/cadastre-lookup-index
 */
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';

import { prisma } from '@/lib/prisma';
import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';
import { CadastreOpenDataClient, CadastreOpenDataError } from '@/lib/cadastre/opendata-client';
import { parseShapefileZip, type ParsedParcel } from '@/lib/spatial/parse';
import { wgs84GeoJsonBatchSql } from '@/lib/db/geo';
import { ParcelRepository } from '@/app-layer/repositories/ParcelRepository';
import {
    readIndexedGeometry,
    selectSettlementParcels,
    type SettlementParcel,
} from '@/lib/cadastre/lookup-index';
import {
    clearSettlementFailure,
    recordSettlementFailure,
    releaseSettlementFetch,
} from '@/lib/cadastre/lookup-state';
import type { CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import { looksProjected, resolveCadastreArchive } from './cadastre-archive';
import type { CadastreLookupIndexJobPayload } from './types';

/**
 * Outlines per reprojection query. Each is one bound parameter, so this bounds
 * the statement's size; a 1 845-parcel village is ten round trips.
 */
const REPROJECT_BATCH = 200;

/** Rows per `createMany` inside the replacing transaction. */
const INSERT_BATCH = 1000;

const EKATTE_RE = /^\d{5}$/;

/** Why an index build failed — logged and kept in the negative cache. Never sent to a client. */
export type CadastreLookupIndexFailure =
    | 'invalid-ekatte'
    | 'not-configured'
    | 'opendata-http'
    | 'opendata-protocol'
    | 'opendata-too_large'
    | 'opendata-walk_budget'
    | 'archive-unreadable'
    | 'archive-empty'
    | 'source-crs-unresolved'
    | 'internal';

class IndexBuildError extends Error {
    constructor(
        readonly reason: CadastreLookupIndexFailure,
        message: string,
    ) {
        super(message);
        this.name = 'IndexBuildError';
    }
}

function failureReason(err: unknown): CadastreLookupIndexFailure {
    if (err instanceof IndexBuildError) return err.reason;
    if (err instanceof CadastreOpenDataError && err.code !== 'not_found') return `opendata-${err.code}`;
    return 'internal';
}

export interface CadastreLookupIndexJobResult {
    ekatte: string;
    outcome: 'indexed' | 'absent';
    /** `CadastreLookupParcel` rows written. */
    parcels: number;
    /** Rows written with no usable outline — answered `unavailable`. */
    unusable: number;
    /** Archive features no lookup of this settlement could ask for. */
    skipped: number;
    /** The archive came from the `CadastreArchive` cache (no portal traffic); null when absent. */
    archiveCached: boolean | null;
    jobRunId: string;
}

interface IndexRowInput {
    cadastralId: string;
    geometry: CadastreLookupFeature['geometry'] | null;
    nusetype: string | null;
}

/**
 * The source CRS, the import's way: the `.prj` when it resolved one, else —
 * only when the coordinates are projected metres — the PostGIS probe between
 * КС2005 and UTM 35N. `undefined` means already WGS84.
 */
async function resolveSourceSrid(
    detectedSrid: number | undefined,
    parcels: ReadonlyArray<ParsedParcel>,
): Promise<number | undefined> {
    if (detectedSrid !== undefined) return detectedSrid;
    if (!looksProjected(parcels)) return undefined;
    const probed = await ParcelRepository.probeSourceSrid(prisma, parcels);
    if (probed === null) {
        throw new IndexBuildError(
            'source-crs-unresolved',
            'the archive is in projected metres and the source CRS could not be resolved',
        );
    }
    return probed;
}

/** Every selected outline in WGS84, validated against the published schema. */
async function reprojectToWgs84(
    parcels: readonly SettlementParcel[],
    sourceSrid: number | undefined,
): Promise<IndexRowInput[]> {
    const out: IndexRowInput[] = [];
    for (let start = 0; start < parcels.length; start += REPROJECT_BATCH) {
        const batch = parcels.slice(start, start + REPROJECT_BATCH);
        const rows = await prisma.$queryRaw<Array<{ i: number; geojson: string | null }>>(
            wgs84GeoJsonBatchSql(
                batch.map((p) => p.geometry),
                sourceSrid,
            ),
        );
        const byIndex = new Map<number, string | null>(rows.map((r) => [Number(r.i), r.geojson]));
        batch.forEach((parcel, i) => {
            const text = byIndex.get(i) ?? null;
            let geometry: CadastreLookupFeature['geometry'] | null = null;
            if (text) {
                try {
                    geometry = readIndexedGeometry(JSON.parse(text));
                } catch {
                    geometry = null;
                }
            }
            out.push({ cadastralId: parcel.cadastralId, geometry, nusetype: parcel.nusetype });
        });
    }
    return out;
}

/** Replace a settlement's index and its marker in one transaction. */
async function replaceSettlementIndex(
    ekatte: string,
    marker: { archiveFetchedAt: Date | null; absent: boolean },
    rows: readonly IndexRowInput[],
): Promise<void> {
    const indexedAt = new Date();
    const inserts: Prisma.PrismaPromise<unknown>[] = [];
    for (let start = 0; start < rows.length; start += INSERT_BATCH) {
        inserts.push(
            prisma.cadastreLookupParcel.createMany({
                data: rows.slice(start, start + INSERT_BATCH).map((row) => ({
                    cadastralId: row.cadastralId,
                    ekatte,
                    geometry: row.geometry === null ? Prisma.DbNull : (row.geometry as Prisma.InputJsonValue),
                    nusetype: row.nusetype,
                })),
            }),
        );
    }
    const state = {
        archiveFetchedAt: marker.archiveFetchedAt,
        absent: marker.absent,
        parcelCount: rows.length,
        indexedAt,
    };
    await prisma.$transaction([
        prisma.cadastreLookupParcel.deleteMany({ where: { ekatte } }),
        ...inserts,
        prisma.cadastreLookupSettlement.upsert({
            where: { ekatte },
            create: { ekatte, ...state },
            update: state,
        }),
    ]);
}

/** Job entry point — build (or rebuild) one settlement's lookup index. */
export async function runCadastreLookupIndex(
    payload: CadastreLookupIndexJobPayload,
): Promise<CadastreLookupIndexJobResult> {
    const { ekatte } = payload;
    const jobRunId = crypto.randomUUID();
    return runJob('cadastre-lookup-index', async () => {
        try {
            if (typeof ekatte !== 'string' || !EKATTE_RE.test(ekatte)) {
                throw new IndexBuildError('invalid-ekatte', 'the payload does not carry a five-digit ЕКАТТЕ');
            }
            const baseUrl = env.CADASTRE_OPENDATA_INDEX_URL;
            if (!baseUrl) {
                throw new IndexBuildError('not-configured', 'CADASTRE_OPENDATA_INDEX_URL is not set');
            }

            const client = new CadastreOpenDataClient({ baseUrl });
            let archive: Awaited<ReturnType<typeof resolveCadastreArchive>>;
            try {
                archive = await resolveCadastreArchive(client, ekatte);
            } catch (err) {
                if (err instanceof CadastreOpenDataError && err.code === 'not_found') {
                    // A COMPLETED walk: КАИС has no such settlement, or no
                    // land-parcels archive for it. A definite answer about the
                    // source, unlike every other failure here.
                    await replaceSettlementIndex(ekatte, { archiveFetchedAt: null, absent: true }, []);
                    await clearSettlementFailure(ekatte);
                    // WARN, not info: this outcome turns every id of the
                    // settlement into a definite `notFound` for a day. One
                    // mistyped ЕКАТТЕ is noise at that level; a portal that
                    // renamed its settlement folders would make EVERY
                    // settlement absent, and that has to be loud in the log
                    // because nothing else would show it (the #1087 shape).
                    logger.warn('cadastre.lookup_index_absent', { component: 'cadastre', ekatte, jobRunId });
                    return {
                        ekatte,
                        outcome: 'absent' as const,
                        parcels: 0,
                        unusable: 0,
                        skipped: 0,
                        archiveCached: null,
                        jobRunId,
                    };
                }
                throw err;
            }

            let parsed: Awaited<ReturnType<typeof parseShapefileZip>>;
            try {
                parsed = await parseShapefileZip(archive.buffer);
            } catch (err) {
                throw new IndexBuildError(
                    'archive-unreadable',
                    `the archive could not be parsed: ${err instanceof Error ? err.message : String(err)}`,
                );
            }

            const { selected, skipped } = selectSettlementParcels(ekatte, parsed.parcels);
            if (selected.length === 0) {
                throw new IndexBuildError(
                    'archive-empty',
                    `the archive yielded no parcel of ${ekatte} (${parsed.parcels.length} features read)`,
                );
            }

            const sourceSrid = await resolveSourceSrid(parsed.srid, parsed.parcels);
            const rows = await reprojectToWgs84(selected, sourceSrid);
            await replaceSettlementIndex(ekatte, { archiveFetchedAt: archive.fetchedAt, absent: false }, rows);
            await clearSettlementFailure(ekatte);

            const unusable = rows.filter((row) => row.geometry === null).length;
            logger.info('cadastre.lookup_index_built', {
                component: 'cadastre',
                ekatte,
                jobRunId,
                parcels: rows.length,
                unusable,
                skipped,
                archiveCached: archive.cached,
                sourceSrid: sourceSrid ?? 4326,
            });
            return {
                ekatte,
                outcome: 'indexed' as const,
                parcels: rows.length,
                unusable,
                skipped,
                archiveCached: archive.cached,
                jobRunId,
            };
        } catch (err) {
            const reason = failureReason(err);
            logger.warn('cadastre.lookup_index_failed', {
                component: 'cadastre',
                ekatte,
                jobRunId,
                reason,
                error: err instanceof Error ? err.message : String(err),
            });
            if (typeof ekatte === 'string' && EKATTE_RE.test(ekatte)) {
                await recordSettlementFailure(ekatte, reason);
            }
            throw err;
        } finally {
            if (typeof ekatte === 'string' && EKATTE_RE.test(ekatte)) {
                await releaseSettlementFetch(ekatte);
            }
        }
    });
}
