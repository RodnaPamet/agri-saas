/**
 * Daily: erase the farms deleted more than 30 days ago (owner decision
 * 2026-12-23). The rules are in `@/lib/privacy/farm-erasure-registry`, the work
 * in `@/app-layer/usecases/farm-erasure`.
 *
 * OFF until the runtime flag `farms.erasure-sweep` is turned on, because it
 * cannot be undone. While OFF a run erases no farm: it logs how many
 * farms are due and how many of those a live subscription would hold back, as
 * counts. The owner reads that line, then turns the flag on (no cohorts: a job
 * carries no user).
 *
 * The queue is `erasedAt IS NULL`, so there is no other marker to keep in step.
 * A farm that fails is recorded with a reason and goes behind the others.
 */
import { randomUUID } from 'node:crypto';

import { deleteExpiredFarmDiaries } from '@/app-layer/usecases/farm-diary-archive';
import {
    countFarmsDueForErasure,
    eraseFarm,
    FarmErasureBlocked,
    findFarmsDueForErasure,
    recordFarmErasureBlocked,
} from '@/app-layer/usecases/farm-erasure';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { logger } from '@/lib/observability/logger';

import type { FarmErasureSweepPayload, JobRunResult } from './types';

/** Few, because one farm can be millions of rows. The rest wait a day. */
const DEFAULT_BATCH = 5;

export async function runFarmErasureSweep(
    payload: FarmErasureSweepPayload = {},
): Promise<{ result: JobRunResult }> {
    const jobRunId = `fes-${randomUUID()}`;
    const startedAt = new Date();
    const log = { component: 'farm-erasure-sweep', jobRunId };

    // Whatever the flag says: a diary exists only because an earlier run saved
    // it, and turning the erasure off is no reason to keep it past its years.
    const diariesExpired = await deleteExpiredFarmDiaries(startedAt);
    if (diariesExpired > 0) logger.info('farm-erasure-sweep.diaries_expired', { ...log, diariesExpired });

    const enforce = await isFeatureEnabled('farms.erasure-sweep', null);
    const reading = await countFarmsDueForErasure(startedAt);

    let scanned = 0;
    let erased = 0;
    let skipped = 0;
    if (!enforce) {
        logger.info('farm-erasure-sweep.dry_run', { ...log, ...reading });
    } else {
        const due = await findFarmsDueForErasure(startedAt, payload.limit ?? DEFAULT_BATCH);
        scanned = due.length;
        for (const tenantId of due) {
            try {
                const outcome = await eraseFarm(tenantId, startedAt);
                if (outcome.applied) {
                    erased += 1;
                    logger.info('farm-erasure-sweep.erased', {
                        ...log, tenantId, deleted: outcome.deleted, objects: outcome.objects,
                    });
                } else {
                    skipped += 1; // Restored or erased since the list was read.
                }
            } catch (err) {
                skipped += 1;
                const reason = err instanceof FarmErasureBlocked ? err.reason : 'UNEXPECTED_ERROR';
                await recordFarmErasureBlocked(tenantId, reason);
                logger.error('farm-erasure-sweep.blocked', {
                    ...log,
                    tenantId,
                    reason,
                    // A database error can quote a row, so only its kind is
                    // logged; our own messages carry no farm data.
                    error: err instanceof FarmErasureBlocked
                        ? err.message
                        : err instanceof Error ? err.name : 'unknown',
                    code: (err as { code?: unknown } | null)?.code ?? null,
                });
            }
        }
        logger.info('farm-erasure-sweep.applied', { ...log, ...reading, scanned, erased, skipped });
    }

    const completedAt = new Date();
    return {
        result: {
            jobName: 'farm-erasure-sweep',
            jobRunId,
            // A blocked farm is a finding, not a failed run.
            success: true,
            startedAt: startedAt.toISOString(),
            completedAt: completedAt.toISOString(),
            durationMs: completedAt.getTime() - startedAt.getTime(),
            itemsScanned: enforce ? scanned : reading.due,
            itemsActioned: erased,
            itemsSkipped: skipped,
            details: { dryRun: !enforce, ...reading, diariesExpired },
        },
    };
}
