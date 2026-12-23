/**
 * sentinel-ndvi-sync — keep 12 months of Sentinel-2 NDVI per parcel (#3582,
 * roadmap step 6). Nightly: the parcels checked longest ago, bounded per run;
 * for each, only the months still missing (and the current one).
 *
 * Our own pipeline (owner 2026-12-18): Earth Search STAC + cloud-optimised
 * GeoTIFFs on AWS, read over HTTPS, only the tiles under the field.
 *
 * It also fills «Риск»'s stored passes for the last 120 days (#3585), so a
 * farmer's 120-day question is answered from the record rather than by
 * reading a season of imagery while they wait. After the first night only the
 * recent tail is read.
 */
import { prisma } from '@/lib/prisma';
import type { RequestContext } from '@/app-layer/types';
import { getPermissionsForRole } from '@/lib/permissions';
import { logger } from '@/lib/observability/logger';
import { parcelsForNdviSyncSql } from '@/lib/db/geo';
import { clearShareOver, readNdvi, searchScenes } from '@/lib/imagery/sentinel2';
import { httpRange as fetchRange, postJson } from '@/lib/imagery/http';
import { syncParcelNdviMonths, type NdviDeps } from '@/app-layer/usecases/parcel-ndvi-months';
import { checkParcelLandscapeFeatures } from '@/app-layer/usecases/landscape-satellite-check';
import { scanParcelLowScrub } from '@/app-layer/usecases/low-scrub';
import { getParcelRiskHistory, HISTORY_MAX_DAYS, networkImageryDeps } from '@/app-layer/usecases/parcel-risk';
import type { ParcelImageryDeps } from '@/lib/imagery/parcel-indices';

/** Parcels per night. The first pass over a parcel reads ~13 months. */
export const NDVI_SWEEP_LIMIT = 30;
export const networkNdviDeps: NdviDeps = {
    searchScenes: (box, from, to) => searchScenes(box, from, to, postJson),
    clearShareOver: (scene, box) => clearShareOver(scene, box, fetchRange),
    readNdvi: (scene, box) => readNdvi(scene, box, fetchRange),
};

async function buildCtx(tenantId: string): Promise<RequestContext | null> {
    const admin = await prisma.tenantMembership.findFirst({
        // Never an erased account: its sole-owner membership stays ACTIVE.
        where: { tenantId, status: 'ACTIVE', role: { in: ['OWNER', 'ADMIN'] }, user: { pseudonymisedAt: null } },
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
    /** «Риск» passes now on record across the swept parcels (#3585). */
    riskPasses: number;
    /** Parcels whose «Риск» fill failed; their NDVI months still synced. */
    riskFailed: number;
    /** Low-scrub areas suggested across the swept parcels (#3584). */
    lowScrub: number;
}

export async function runSentinelNdviSync(
    payload: { tenantId?: string; parcelId?: string },
    deps: NdviDeps = networkNdviDeps,
    imagery: ParcelImageryDeps = networkImageryDeps,
): Promise<NdviSweepRun> {
    const targets = payload.tenantId && payload.parcelId
        ? [{ tenantId: payload.tenantId, parcelId: payload.parcelId }]
        : await prisma.$queryRaw<Array<{ tenantId: string; parcelId: string }>>(parcelsForNdviSyncSql(NDVI_SWEEP_LIMIT));
    const run: NdviSweepRun = { candidates: targets.length, synced: 0, months: 0, skipped: 0, clearedSuspect: 0, riskPasses: 0, riskFailed: 0, lowScrub: 0 };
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
                // Low scrub (#3584), from the same stored months. Its own
                // catch, like «Риск»'s below: the sync landed either way.
                try {
                    run.lowScrub += (await scanParcelLowScrub(ctx, t.parcelId)).suggested;
                } catch (err) {
                    logger.warn('ndvi_sync.low_scrub_failed', { component: 'sentinel-ndvi-sync', parcelId: t.parcelId, error: err instanceof Error ? err.message : String(err) });
                }
                // Its own catch: a «Риск» failure must not count the NDVI
                // sync, which landed, as skipped.
                try {
                    const h = await getParcelRiskHistory(ctx, t.parcelId, HISTORY_MAX_DAYS, { imagery, skipCache: true });
                    run.riskPasses += h.passes.length;
                } catch (err) {
                    run.riskFailed++;
                    logger.warn('ndvi_sync.risk_failed', { component: 'sentinel-ndvi-sync', parcelId: t.parcelId, error: err instanceof Error ? err.message : String(err) });
                }
            } else run.skipped++;
        } catch (err) {
            run.skipped++;
            logger.warn('ndvi_sync.failed', { component: 'sentinel-ndvi-sync', parcelId: t.parcelId, error: err instanceof Error ? err.message : String(err) });
        }
    }
    logger.info('ndvi_sync.reading', { component: 'sentinel-ndvi-sync', ...run });
    return run;
}
