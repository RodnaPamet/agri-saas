/**
 * landscape-feature-scan — find ДЗЕС 8б landscape features on farms' fields
 * from Meta's canopy-height map (#3575, roadmap step 5).
 *
 * Two modes, one job:
 *   - `{ tenantId, parcelId }`: one parcel, queued the first time its features
 *     are opened (`requestLandscapeScan`).
 *   - `{}`: the nightly sweep — every parcel never scanned, or scanned for a
 *     different outline, bounded per run.
 *
 * Each scan reads ~2 MB of canopy over HTTPS (only the rows under the field)
 * and holds no database connection while it does.
 */
import { prisma } from '@/lib/prisma';
import type { RequestContext } from '@/app-layer/types';
import { getPermissionsForRole } from '@/lib/permissions';
import { logger } from '@/lib/observability/logger';
import { parcelsNeedingLandscapeScanSql } from '@/lib/db/geo';
import { scanParcelLandscapeFeatures, type LandscapeScanDeps } from '@/app-layer/usecases/landscape-features';

/** Parcels per sweep — ~20 s each, so a run stays well inside an hour. */
export const LANDSCAPE_SWEEP_LIMIT = 50;
const FETCH_TIMEOUT_MS = 60_000;

export const networkDeps: LandscapeScanDeps = {
    fetchRange: async (url, start, end) => {
        const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        // A server that ignored the range would send the whole 355 MB tile.
        if (res.status !== 206) throw new Error(`canopy: ${url} answered ${res.status} to a range request`);
        return Buffer.from(await res.arrayBuffer());
    },
    fetchJson: async (url) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`canopy: ${url} answered ${res.status}`);
        return res.json();
    },
};

/** A write-capable context for one farm: its first active owner or admin. */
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
        requestId: `landscape-scan-${tenantId}`,
        userId: admin.userId,
        tenantId,
        role: admin.role,
        permissions: { canRead: true, canWrite: true, canAdmin: appPermissions.admin.manage, canAudit: false, canExport: false },
        appPermissions,
    };
}

export interface LandscapeScanRun {
    candidates: number;
    scanned: number;
    features: number;
    /** Not scanned this run: no outline, across two tiles, no admin, or a failure. */
    skipped: number;
}

export async function runLandscapeFeatureScan(
    payload: { tenantId?: string; parcelId?: string },
    deps: LandscapeScanDeps = networkDeps,
): Promise<LandscapeScanRun> {
    const targets = payload.tenantId && payload.parcelId
        ? [{ tenantId: payload.tenantId, parcelId: payload.parcelId }]
        : await prisma.$queryRaw<Array<{ tenantId: string; parcelId: string }>>(parcelsNeedingLandscapeScanSql(LANDSCAPE_SWEEP_LIMIT));

    const run: LandscapeScanRun = { candidates: targets.length, scanned: 0, features: 0, skipped: 0 };
    const ctxs = new Map<string, RequestContext | null>();
    for (const t of targets) { // guardrail-allow: n+1 — bounded sweep, one scan per parcel
        if (!ctxs.has(t.tenantId)) ctxs.set(t.tenantId, await buildCtx(t.tenantId));
        const ctx = ctxs.get(t.tenantId);
        if (!ctx) {
            run.skipped++;
            continue;
        }
        try {
            const r = await scanParcelLandscapeFeatures(ctx, t.parcelId, deps);
            if (r.status === 'scanned') {
                run.scanned++;
                run.features += r.features;
            } else if (r.status !== 'unchanged') {
                run.skipped++;
            }
        } catch (err) {
            // One field's failure must not stop the sweep; it is retried next night.
            run.skipped++;
            logger.warn('landscape_scan.failed', {
                component: 'landscape-feature-scan',
                parcelId: t.parcelId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    logger.info('landscape_scan.reading', { component: 'landscape-feature-scan', ...run });
    return run;
}
