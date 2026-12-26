/**
 * Queue a landscape scan for a parcel that has never been scanned (#3575), so
 * opening its features does not wait for the nightly sweep. The job id is the
 * parcel's, so repeated reads queue one scan, not one each.
 *
 * Best-effort by design: a queue that cannot be reached leaves the sweep to
 * do it, and the read still answers.
 */
import type { RequestContext } from '../types';
import { enqueue } from '../jobs/queue';
import { jobIdFor } from '../jobs/job-id';
import { logger } from '@/lib/observability/logger';

export async function requestLandscapeScan(ctx: RequestContext, parcelId: string): Promise<boolean> {
    try {
        await enqueue(
            'landscape-feature-scan',
            { tenantId: ctx.tenantId, parcelId },
            { jobId: jobIdFor('landscape-scan', parcelId) },
        );
        return true;
    } catch (err) {
        logger.warn('landscape_scan.enqueue_failed', {
            component: 'landscape-features',
            parcelId,
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    }
}
