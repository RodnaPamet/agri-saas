/**
 * Cadastre lookup index — one settlement's КАИС archive, parsed once (#3307).
 *
 * Queued by the lookup (`GET …/cadastre/parcels/lookup`) for a settlement it
 * has no fresh index for, deduplicated by ЕКАТТЕ, so concurrent lookups never
 * queue two. It runs on its own queue and worker (`CADASTRE_LOOKUP_QUEUE_NAME`,
 * concurrency 3), so its walks never hold the main worker's slots. The job:
 *
 *   0. returns at once if the settlement already has a fresh index — a lookup
 *      that read the marker just before another job committed and released
 *      can claim and queue a second job for a settlement that no longer needs
 *      one; without this it would walk the portal again;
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
 *   - absent  — a COMPLETE walk found no such settlement (`not_found`, which
 *     the client throws only when no listing on the way was empty): a marker
 *     with `absent`, so its ids are `notFound` for a day without walking the
 *     portal again;
 *   - failed  — anything else: the settlement goes into the short negative
 *     cache and its ids are `unavailable`, never `notFound`. That includes a
 *     settlement folder with no land-parcels zip in it (`no_archive`: КАИС
 *     regenerates archives per oblast on a rolling cycle, so it may be caught
 *     mid-regeneration), an archive that yields no parcel of this settlement
 *     (a reading problem, not an empty settlement), and an "absent" verdict
 *     for a settlement that was previously indexed WITH parcels — a village
 *     does not stop existing, so that is the portal misbehaving, and the old
 *     rows are kept rather than replaced by a day of `notFound`.
 *
 * Per parcel: one that IS in the archive with an outline PostGIS cannot make
 * usable is stored without geometry, and that one id is answered
 * `unavailable`. One the PARSER drops — no polygonal geometry at all — never
 * reaches this job, so its id gets no row and is answered `notFound`. That gap
 * is not closable here (the parser does not report which ids it dropped), so
 * the count is logged (`droppedNoPolygon` on `cadastre.lookup_index_built`)
 * to make it visible; on the one real archive measured it was zero.
 *
 * While it runs the job refreshes its in-flight claim every
 * `CADASTRE_LOOKUP_HEARTBEAT_MS`, so a slow walk never goes stale; whatever
 * happens, the claim is released in `finally`, after the last heartbeat has
 * settled. Every run then prunes up to `CADASTRE_LOOKUP_PRUNE_BATCH`
 * settlements whose index is older than `CADASTRE_LOOKUP_PRUNE_AFTER_MS`, so
 * the global index cannot grow without bound.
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
import { CADASTRE_ARCHIVE_UNPACKED_LIMIT } from '@/lib/spatial/limits';
import { parseShapefileZip, type ParsedParcel } from '@/lib/spatial/parse';
import { wgs84GeoJsonBatchSql } from '@/lib/db/geo';
import { bboxColumnsOfGeometry } from '@/lib/cadastre/parcel-bbox';
import { ParcelRepository } from '@/app-layer/repositories/ParcelRepository';
import {
    CADASTRE_LOOKUP_HEARTBEAT_MS,
    CADASTRE_LOOKUP_PRUNE_AFTER_MS,
    CADASTRE_LOOKUP_PRUNE_BATCH,
    isLookupIndexFresh,
    readIndexedGeometry,
    selectSettlementParcels,
    type SettlementParcel,
} from '@/lib/cadastre/lookup-index';
import {
    clearSettlementFailure,
    recordSettlementFailure,
    refreshSettlementFetch,
    releaseSettlementFetch,
} from '@/lib/cadastre/lookup-state';
import type { CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import { looksProjected, resolveCadastreArchive } from './cadastre-archive';
import { isFolderMapStale, prismaFolderSource, queueFolderMapBuild } from './cadastre-folder-map';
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
    | 'opendata-no_archive'
    | 'opendata-rate_limited'
    | 'opendata-map_pending'
    | 'absent-after-indexed'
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
    /**
     * `already-fresh`: another job indexed the settlement first; nothing was read.
     * `waiting-for-map`: the КАИС folder map has no entry for the settlement yet
     * and is being built (#3333); nothing was read, nothing recorded as failed,
     * and the next lookup asks again.
     */
    outcome: 'indexed' | 'absent' | 'already-fresh' | 'waiting-for-map';
    /** `CadastreLookupParcel` rows written. */
    parcels: number;
    /** Rows written with no usable outline — answered `unavailable`. */
    unusable: number;
    /** Archive features no lookup of this settlement could ask for. */
    skipped: number;
    /** Archive features the parser dropped for having no polygon — answered `notFound`. */
    droppedNoPolygon: number;
    /** The archive came from the `CadastreArchive` cache (no portal traffic); null when absent. */
    archiveCached: boolean | null;
    jobRunId: string;
}

interface IndexRowInput {
    cadastralId: string;
    geometry: CadastreLookupFeature['geometry'] | null;
    nusetype: string | null;
    locality: string | null;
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
            out.push({ cadastralId: parcel.cadastralId, geometry, nusetype: parcel.nusetype, locality: parcel.locality });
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
                    locality: row.locality,
                    // The viewport overlay's read key (#3325), DERIVED from the
                    // outline that is being written in this same row — so the
                    // box can never describe a different shape than the one
                    // stored, and a rebuild recomputes it rather than carrying
                    // a stale one forward. Null box ⇔ no usable outline, which
                    // is the row the lookup answers `unavailable` for.
                    ...(bboxColumnsOfGeometry(row.geometry) ?? {}),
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

/**
 * Drop the index of up to `CADASTRE_LOOKUP_PRUNE_BATCH` settlements whose
 * marker is older than `CADASTRE_LOOKUP_PRUNE_AFTER_MS`. Best-effort: a failed
 * prune is logged, never the job's failure.
 *
 * Two statements, rows first, and each is safe against a concurrent rebuild of
 * the same settlement by another job. The rows' DELETE selects its
 * settlements and their rows from ONE snapshot, so it can never see a
 * rebuild's new rows beside the old marker — a rebuild that commits after it
 * started keeps its rows. The marker DELETE then removes only markers that are
 * still old AND have no row left, so a rebuilt (fresh) marker is never removed,
 * and a marker is never left without the rows it vouches for: deleting the
 * marker first and the rows second could delete a rebuild's new rows under its
 * new marker, and a fresh marker with no rows answers every id `notFound`.
 */
async function pruneStaleIndexes(now: number): Promise<number> {
    const cutoff = new Date(now - CADASTRE_LOOKUP_PRUNE_AFTER_MS);
    const rows = await prisma.$executeRaw`
        DELETE FROM "CadastreLookupParcel"
        WHERE "ekatte" IN (
            SELECT "ekatte" FROM "CadastreLookupSettlement"
            WHERE "indexedAt" < ${cutoff}
            ORDER BY "indexedAt" ASC
            LIMIT ${CADASTRE_LOOKUP_PRUNE_BATCH}
        )`;
    const markers = await prisma.$executeRaw`
        DELETE FROM "CadastreLookupSettlement" s
        WHERE s."indexedAt" < ${cutoff}
          AND NOT EXISTS (SELECT 1 FROM "CadastreLookupParcel" p WHERE p."ekatte" = s."ekatte")`;
    return rows + markers;
}

/** Job entry point — build (or rebuild) one settlement's lookup index. */
export async function runCadastreLookupIndex(
    payload: CadastreLookupIndexJobPayload,
): Promise<CadastreLookupIndexJobResult> {
    const { ekatte } = payload;
    const jobRunId = crypto.randomUUID();
    return runJob('cadastre-lookup-index', async () => {
        const valid = typeof ekatte === 'string' && EKATTE_RE.test(ekatte);
        // The heartbeat. `beat` is the last refresh in flight, awaited before
        // the release so a refresh can never land AFTER it and resurrect a
        // claim with no job behind it.
        let beat: Promise<void> = Promise.resolve();
        const heartbeat = valid
            ? setInterval(() => {
                  beat = refreshSettlementFetch(ekatte);
              }, CADASTRE_LOOKUP_HEARTBEAT_MS)
            : undefined;
        heartbeat?.unref?.();
        try {
            if (!valid) {
                throw new IndexBuildError('invalid-ekatte', 'the payload does not carry a five-digit ЕКАТТЕ');
            }
            beat = refreshSettlementFetch(ekatte);

            const previous = await prisma.cadastreLookupSettlement.findUnique({
                where: { ekatte },
                select: { absent: true, archiveFetchedAt: true, indexedAt: true, parcelCount: true },
            });
            if (previous && isLookupIndexFresh(previous)) {
                logger.info('cadastre.lookup_index_already_fresh', { component: 'cadastre', ekatte, jobRunId });
                return {
                    ekatte,
                    outcome: 'already-fresh' as const,
                    parcels: 0,
                    unusable: 0,
                    skipped: 0,
                    droppedNoPolygon: 0,
                    archiveCached: null,
                    jobRunId,
                };
            }

            const baseUrl = env.CADASTRE_OPENDATA_INDEX_URL;
            if (!baseUrl) {
                throw new IndexBuildError('not-configured', 'CADASTRE_OPENDATA_INDEX_URL is not set');
            }

            const client = new CadastreOpenDataClient({ baseUrl, folders: prismaFolderSource() });
            let archive: Awaited<ReturnType<typeof resolveCadastreArchive>>;
            try {
                archive = await resolveCadastreArchive(client, ekatte);
            } catch (err) {
                if (err instanceof CadastreOpenDataError && err.code === 'map_pending') {
                    // Not a failure: the map that says where the settlement is
                    // is still being built. No negative-cache entry, so the
                    // lookup keeps answering `pending` and asks again; that
                    // costs the portal nothing (the map is read before a
                    // session is opened).
                    await queueFolderMapBuild('lookup-index');
                    logger.info('cadastre.lookup_index_waiting_for_map', { component: 'cadastre', ekatte, jobRunId });
                    return {
                        ekatte,
                        outcome: 'waiting-for-map' as const,
                        parcels: 0,
                        unusable: 0,
                        skipped: 0,
                        droppedNoPolygon: 0,
                        archiveCached: null,
                        jobRunId,
                    };
                }
                if (err instanceof CadastreOpenDataError && err.code === 'not_found') {
                    // A COMPLETE walk (the client throws `not_found` only when
                    // no listing on the way was empty): КАИС has no such
                    // settlement. A definite answer about the source — unless
                    // the settlement WAS indexed with parcels before. A village
                    // does not stop existing; the portal misbehaving does, so
                    // the good index is kept and this is a failure.
                    if (previous && !previous.absent && previous.parcelCount > 0) {
                        throw new IndexBuildError(
                            'absent-after-indexed',
                            `the walk found no ${ekatte}, which was indexed with ${previous.parcelCount} parcels`,
                        );
                    }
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
                        droppedNoPolygon: 0,
                        archiveCached: null,
                        jobRunId,
                    };
                }
                throw err;
            }

            let parsed: Awaited<ReturnType<typeof parseShapefileZip>>;
            try {
                // Its own unpacked cap (#3317) — same reason as
                // `cadastre-import`: a whole settlement's archive is
                // ordinary input here and is past the upload default.
                parsed = await parseShapefileZip(archive.buffer, {
                    unpackedCapBytes: CADASTRE_ARCHIVE_UNPACKED_LIMIT,
                });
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
            // A map older than its window is rebuilt on demand — this is the
            // demand. The build skips nothing then, so it re-lists every
            // commune and picks up settlement folders КАИС has added.
            if (await isFolderMapStale()) await queueFolderMapBuild('stale');

            const unusable = rows.filter((row) => row.geometry === null).length;
            logger.info('cadastre.lookup_index_built', {
                component: 'cadastre',
                ekatte,
                jobRunId,
                parcels: rows.length,
                unusable,
                skipped,
                // Features the parser dropped for having no polygon: their
                // ids have no row and are answered `notFound` (module docblock).
                droppedNoPolygon: parsed.skipped,
                archiveCached: archive.cached,
                sourceSrid: sourceSrid ?? 4326,
            });
            return {
                ekatte,
                outcome: 'indexed' as const,
                parcels: rows.length,
                unusable,
                skipped,
                droppedNoPolygon: parsed.skipped,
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
            if (valid) {
                await recordSettlementFailure(ekatte, reason);
            }
            throw err;
        } finally {
            if (heartbeat) clearInterval(heartbeat);
            if (valid) {
                await beat;
                await releaseSettlementFetch(ekatte);
                try {
                    const pruned = await pruneStaleIndexes(Date.now());
                    if (pruned > 0) {
                        logger.info('cadastre.lookup_index_pruned', { component: 'cadastre', jobRunId, rows: pruned });
                    }
                } catch (err) {
                    logger.warn('cadastre.lookup_index_prune_failed', {
                        component: 'cadastre',
                        jobRunId,
                        error: err instanceof Error ? err.message : String(err),
                    });
                }
            }
        }
    });
}
