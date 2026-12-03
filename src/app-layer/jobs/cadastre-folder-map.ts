/**
 * The КАИС OpenData folder map (#3333) — where each settlement's folder is, so
 * a lookup or import reads ONE folder instead of walking the portal.
 *
 * ## Why a map
 *
 * Measured 2026-12-03 from production and from a developer Mac: the portal
 * answers 403 to a burst of reads (read #56 of an unpaced walk, 1.6 s in) and
 * then refuses the address for a while. A settlement is three levels down
 * (oblast → община → settlement) with no index by ЕКАТТЕ, so finding one took
 * dozens to hundreds of reads: the #3307 lookup and the КАИС import failed in
 * production on exactly that. The tree is walked here, PACED by the client
 * (`READ_INTERVAL_MS`), and every settlement folder lands in
 * `CadastreSettlementFolder`.
 *
 * ## Resumable, and refreshed on demand
 *
 * A walk the portal cuts short (`rate_limited`) throws; BullMQ retries it with
 * a long exponential backoff, and the retry skips communes listed within
 * `COMMUNE_REFRESH_MS`, so it resumes rather than starting over. The map is
 * `completedAt` only after a walk with no empty listing — only then is an
 * ЕКАТТЕ missing from it "not published" (`SettlementFolderSource.isComplete`).
 * There is no cron: the scheduler registers repeatables on the main queue,
 * and this job runs on the cadastre lookup queue. Instead a lookup that finds
 * the map missing or older than `MAP_STALE_MS` queues it (`queueFolderMapBuild`).
 *
 * GLOBAL open data like `CadastreArchive`: no tenant, no RLS.
 *
 * @module app-layer/jobs/cadastre-folder-map
 */
import crypto from 'node:crypto';

import { env } from '@/env';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';
import {
    CadastreOpenDataClient,
    type FolderWalkResult,
    type SettlementFolderSource,
} from '@/lib/cadastre/opendata-client';

import { enqueue } from './queue';
import type { CadastreFolderMapPayload } from './types';

/** The one `CadastreFolderMap` row. */
export const FOLDER_MAP_ID = 'kais';
/** A commune listed more recently than this is skipped by a walk (resume, refresh). */
export const COMMUNE_REFRESH_MS = 28 * 24 * 60 * 60 * 1000;
/** A map completed longer ago than this is rebuilt when a lookup next needs it. */
export const MAP_STALE_MS = 30 * 24 * 60 * 60 * 1000;
/** BullMQ deduplication id: one walk at a time, however many lookups ask. */
export const FOLDER_MAP_JOB_KEY = 'cadastre-folder-map';
/** Upper bound on the settlement folders read back for the resume set (~5,300 exist). */
const MAX_FOLDERS = 20_000;

/** The production folder source: the map in Postgres. */
export function prismaFolderSource(): SettlementFolderSource {
    return {
        async find(ekatte) {
            const row = await prisma.cadastreSettlementFolder.findUnique({
                where: { ekatte },
                select: { path: true },
            });
            return row?.path ?? null;
        },
        async isComplete() {
            const map = await prisma.cadastreFolderMap.findUnique({
                where: { id: FOLDER_MAP_ID },
                select: { completedAt: true },
            });
            return map?.completedAt != null;
        },
    };
}

/**
 * Whether the map has never been completed, or was completed too long ago.
 * An unreadable map row answers `false`: this only decides whether to queue a
 * refresh, and must never fail the index build that asks.
 */
export async function isFolderMapStale(now: number = Date.now()): Promise<boolean> {
    try {
        const map = await prisma.cadastreFolderMap.findUnique({
            where: { id: FOLDER_MAP_ID },
            select: { completedAt: true },
        });
        return !map?.completedAt || now - map.completedAt.getTime() > MAP_STALE_MS;
    } catch (err) {
        logger.warn('cadastre.folder_map_read_failed', {
            component: 'cadastre',
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    }
}

/**
 * Queue a map build unless one is already queued or running. Best-effort: a
 * caller that cannot queue it still answers its own request (pending), and
 * the next request asks again.
 */
export async function queueFolderMapBuild(reason: string): Promise<void> {
    try {
        await enqueue('cadastre-folder-map', {}, { deduplication: { id: FOLDER_MAP_JOB_KEY } });
        logger.info('cadastre.folder_map_queued', { component: 'cadastre', reason });
    } catch (err) {
        logger.warn('cadastre.folder_map_queue_failed', {
            component: 'cadastre',
            reason,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

export interface CadastreFolderMapJobResult extends FolderWalkResult {
    /** Settlement folders written by this walk. */
    settlements: number;
    /** The walk listed every commune with no empty listing: the map is complete. */
    completed: boolean;
    jobRunId: string;
}

/** Job entry point — walk the portal, paced, and fill the folder map. */
export async function runCadastreFolderMap(
    _payload: CadastreFolderMapPayload,
    deps: { client?: CadastreOpenDataClient; now?: () => Date } = {},
): Promise<CadastreFolderMapJobResult> {
    const jobRunId = crypto.randomUUID();
    const now = deps.now ?? (() => new Date());
    return runJob('cadastre-folder-map', async () => {
        const baseUrl = env.CADASTRE_OPENDATA_INDEX_URL;
        if (!deps.client && !baseUrl) {
            throw new Error('CADASTRE_OPENDATA_INDEX_URL is not set');
        }
        const client = deps.client ?? new CadastreOpenDataClient({ baseUrl: baseUrl as string });
        const startedAt = now();
        await prisma.cadastreFolderMap.upsert({
            where: { id: FOLDER_MAP_ID },
            create: { id: FOLDER_MAP_ID, startedAt },
            update: { startedAt },
        });

        // Communes listed recently: read once, so a resumed walk skips them
        // without a query per commune.
        const cutoff = new Date(startedAt.getTime() - COMMUNE_REFRESH_MS);
        const fresh = new Set(
            (
                await prisma.cadastreSettlementFolder.findMany({
                    where: { listedAt: { gte: cutoff } },
                    select: { communePath: true },
                    distinct: ['communePath'],
                    take: MAX_FOLDERS,
                })
            ).map((row) => row.communePath),
        );

        let settlements = 0;
        const walk = await client.walkSettlementFolders({
            skipCommune: async (communePath) => fresh.has(communePath),
            onCommune: async (communePath, folders) => {
                const listedAt = now();
                await prisma.$transaction(
                    folders.map((folder) =>
                        prisma.cadastreSettlementFolder.upsert({
                            where: { ekatte: folder.ekatte },
                            create: { ekatte: folder.ekatte, name: folder.name, path: folder.path, communePath, listedAt },
                            update: { name: folder.name, path: folder.path, communePath, listedAt },
                        }),
                    ),
                );
                settlements += folders.length;
            },
        });

        const completed = walk.emptyListings === 0;
        if (completed) {
            await prisma.cadastreFolderMap.update({
                where: { id: FOLDER_MAP_ID },
                data: { completedAt: now() },
            });
        }
        // WARN when incomplete: a portal answering empty listings would keep
        // every lookup of an unlisted ЕКАТТЕ pending, and nothing else says so.
        (completed ? logger.info : logger.warn)('cadastre.folder_map_walked', {
            component: 'cadastre',
            jobRunId,
            ...walk,
            settlements,
            completed,
        });
        return { ...walk, settlements, completed, jobRunId };
    });
}
