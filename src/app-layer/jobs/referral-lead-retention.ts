/**
 * Referral-lead retention sweep (#3653; owner, 2026-12-21).
 *
 * A `ReferralLead` is a would-be farm owner's name, phone and optional email,
 * left on `/r/{code}` so platform staff can call them about an access key
 * (P10.5). Staff delete a lead they have handled; nothing deleted one nobody
 * handled. The owner ruled 180 days from the request, whether or not staff
 * called — a referral is a one-off call, and no deal or policy hangs on it, so
 * it is shorter than the 24 months of offer and insurance requests.
 *
 * One stage, as `insurance-lead-retention`: the model has no `deletedAt` and
 * no uniqueness a soft delete would need to keep holding, so a lead past the
 * window is deleted outright. Runs on the base client (every lead, no tenant —
 * the model is tenantless and bypass-only under RLS) and decides on
 * `createdAt` alone, so it never decrypts a contact detail.
 *
 * @module app-layer/jobs/referral-lead-retention
 */
import { prisma as defaultPrisma } from '@/lib/prisma';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';

/**
 * How long a referral lead is kept: 180 days from the request (owner,
 * 2026-12-21). **The single source of truth**: the privacy notice renders the
 * period from it, so changing it changes what people are told.
 */
export const REFERRAL_LEAD_RETENTION_DAYS = 180;

const DAY_MS = 86_400_000;

export interface ReferralLeadRetentionOptions {
    now?: Date;
    dryRun?: boolean;
    /** Injectable client for tests. */
    db?: typeof defaultPrisma;
    retentionDays?: number;
}

export interface ReferralLeadRetentionResult {
    /** Leads past the window that were (or would be) deleted. */
    deleted: number;
    dryRun: boolean;
}

export async function runReferralLeadRetentionSweep(
    options: ReferralLeadRetentionOptions = {},
): Promise<ReferralLeadRetentionResult> {
    return runJob('referral-lead-retention', async () => {
        const db = options.db ?? defaultPrisma;
        const now = options.now ?? new Date();
        const dryRun = options.dryRun ?? false;
        const retentionDays = options.retentionDays ?? REFERRAL_LEAD_RETENTION_DAYS;

        const deleteBefore = new Date(now.getTime() - retentionDays * DAY_MS);
        // `lt`, never `lte`: a lead exactly at the boundary is still inside
        // the window the notice promises.
        const where = { createdAt: { lt: deleteBefore } };

        if (dryRun) {
            const deleted = await db.referralLead.count({ where });
            logger.info('referral-lead retention dry run', { component: 'job', deleted, retentionDays });
            return { deleted, dryRun: true };
        }

        const result = await db.referralLead.deleteMany({ where });
        logger.info('referral-lead retention sweep complete', {
            component: 'job',
            deleted: result.count,
            retentionDays,
        });
        return { deleted: result.count, dryRun: false };
    });
}
