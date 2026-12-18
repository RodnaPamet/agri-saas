/**
 * sentinel-ndvi-sync — keep 12 months of Sentinel-2 NDVI per parcel (#3582,
 * roadmap step 6). Nightly: the parcels checked longest ago, bounded per run;
 * for each, only the months still missing (and the current one).
 *
 * Our own pipeline (owner 2026-12-18): Earth Search STAC + cloud-optimised
 * GeoTIFFs on AWS, read over HTTPS, only the tiles under the field.
 */
import { prisma } from '@/lib/prisma';
import type { RequestContext } from '@/app-layer/types';
import { getPermissionsForRole } from '@/lib/permissions';
import { logger } from '@/lib/observability/logger';
import { parcelsForNdviSyncSql } from '@/lib/db/geo';
import { clearShareOver, readNdvi, searchScenes } from '@/lib/imagery/sentinel2';
import type { RangeFetch } from '@/lib/imagery/cog-window';
import { syncParcelNdviMonths, type NdviDeps } from '@/app-layer/usecases/parcel-ndvi-months';
import { checkParcelLandscapeFeatures } from '@/app-layer/usecases/landscape-satellite-check';

/** Parcels per night. The first pass over a parcel reads ~13 months. */
export const NDVI_SWEEP_LIMIT = 30;
const TIMEOUT_MS = 60_000;

const fetchRange: RangeFetch = async (url, start, end) => {
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    // A server ignoring the range would send a whole 200 MB band.
    if (res.status !== 206) throw new Error(`sentinel: ${url} answered ${res.status} to a range request`);
    return Buffer.from(await res.arrayBuffer());
};

const postJson = async (url: string, body: unknown) => {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`sentinel: STAC search answered ${res.status}`);
    return res.json();
};

export const networkNdviDeps: NdviDeps = {
    searchScenes: (box, from, to) => searchScenes(box, from, to, postJson),
    clearShareOver: (scene, box) => clearShareOver(scene, box, fetchRange),
    readNdvi: (scene, box) => readNdvi(scene, box, fetchRange),
};

async function buildCtx(tenantId: string): Promise<RequestContext | null> {
    const admin = await prisma.tenantMembership.findFirst({
        where: { tenantId, status: 'ACTIVE', role: { in: ['OWNER', 'ADMIN'] } },
        select: { userId: true, role: true },
        orderBy: { createdAt: 'asc' },
    });
    if (!admin) return null;
    const appPermissions = getPermissionsForRole(admin.role);
    return {
        requestId: `sentinel-ndvi-${tenantId}`,
        userId: admin.userId,
        tenantId,
        role: admin.role,
        permissions: { canRead: true, canWrite: true, canAdmin: appPermissions.admin.manage, canAudit: false, canExport: false },
        appPermissions,
    };
}

export interface NdviSweepRun {
    candidates: number;
    synced: number;
    months: number;
    skipped: number;
    /** Landscape features that now look cleared. */
    clearedSuspect: number;
}

export async function runSentinelNdviSync(
    payload: { tenantId?: string; parcelId?: string },
    deps: NdviDeps = networkNdviDeps,
): Promise<NdviSweepRun> {
    const targets = payload.tenantId && payload.parcelId
        ? [{ tenantId: payload.tenantId, parcelId: payload.parcelId }]
        : await prisma.$queryRaw<Array<{ tenantId: string; parcelId: string }>>(parcelsForNdviSyncSql(NDVI_SWEEP_LIMIT));
    const run: NdviSweepRun = { candidates: targets.length, synced: 0, months: 0, skipped: 0, clearedSuspect: 0 };
    const ctxs = new Map<string, RequestContext | null>();
    for (const t of targets) { // guardrail-allow: n+1 — bounded sweep, one parcel at a time
        if (!ctxs.has(t.tenantId)) ctxs.set(t.tenantId, await buildCtx(t.tenantId));
        const ctx = ctxs.get(t.tenantId);
        if (!ctx) { run.skipped++; continue; }
        try {
            const r = await syncParcelNdviMonths(ctx, t.parcelId, deps);
            if (r.status === 'synced') {
                run.synced++;
                run.months += r.fetched;
                // The cleared check (#3583) reads only what is now stored.
                run.clearedSuspect += (await checkParcelLandscapeFeatures(ctx, t.parcelId)).clearedSuspect;
            } else run.skipped++;
        } catch (err) {
            run.skipped++;
            logger.warn('ndvi_sync.failed', { component: 'sentinel-ndvi-sync', parcelId: t.parcelId, error: err instanceof Error ? err.message : String(err) });
        }
    }
    logger.info('ndvi_sync.reading', { component: 'sentinel-ndvi-sync', ...run });
    return run;
}
