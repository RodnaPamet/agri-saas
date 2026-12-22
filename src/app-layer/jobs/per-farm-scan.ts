/**
 * Read a deployment-wide sweep's rows with a quota PER FARM.
 *
 * A sweep that takes "the N oldest rows of every farm" gives all N to
 * whichever farm has the most old rows, and every other farm is then missed
 * with nothing erroring. So the farms holding any matching row are listed
 * first, and each is read on its own up to its own cap: how much one farm
 * holds cannot change what another is told.
 *
 * Hitting the cap is logged, because a farm silently cut short is the same
 * failure at a smaller scale.
 */
import { logger } from '@/lib/observability/logger';

/** Rows read from one farm in one run. */
export const PER_FARM_SCAN_CAP = 1000;

export async function scanPerFarm<T>(opts: {
    /** The job's name, for the cap warning. */
    job: string;
    /** Set when the run is scoped to one farm, which needs no listing. */
    tenantId?: string;
    /**
     * The farms with at least one matching row (`groupBy` on `tenantId`). Await
     * it into a local before returning: returned directly, Prisma infers its
     * generics from this type and the call does not compile.
     */
    listFarms: () => Promise<ReadonlyArray<{ tenantId: string }>>;
    /** One farm's rows, in the order the cap should keep them. */
    readFarm: (tenantId: string, take: number) => Promise<T[]>;
    cap?: number;
}): Promise<T[]> {
    const cap = opts.cap ?? PER_FARM_SCAN_CAP;
    const farms = opts.tenantId ? [{ tenantId: opts.tenantId }] : await opts.listFarms();
    const out: T[] = [];
    for (const { tenantId } of farms) {
        const rows = await opts.readFarm(tenantId, cap + 1);
        if (rows.length > cap) {
            logger.warn('job.farm_scan_capped', { component: 'job', jobName: opts.job, tenantId, cap });
            rows.length = cap;
        }
        for (const row of rows) out.push(row);
    }
    return out;
}

/**
 * Rows one run reads ALONGSIDE its scan, for all its farms together: the people
 * to tell, or the notices already prepared. Not per farm, so past it some farms
 * are told nothing, and {@link warnIfReadCapped} is what says so.
 */
export const RELATED_READ_CAP = 5000;

export function warnIfReadCapped(job: string, read: string, rows: number): void {
    if (rows < RELATED_READ_CAP) return;
    logger.warn('job.related_read_capped', { component: 'job', jobName: job, read, cap: RELATED_READ_CAP });
}
