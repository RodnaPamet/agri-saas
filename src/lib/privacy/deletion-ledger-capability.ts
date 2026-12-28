/**
 * `capabilities.deletionLedger` on `/api/readyz`: are deletions reaching the
 * record kept outside the database (#3762)?
 *
 * WATCHED, not gated, like every sibling: a deletion works without it, and what
 * is at stake is a restore that may never happen. It reads the backlog from the
 * database and not from the job, so a job that has stopped shows as `behind`.
 * No figures: this endpoint is anonymous.
 */
import { deletionLedgerHorizon, MISSING_ENTRIES_SQL } from './deletion-ledger';
import { deletionLedgerConfig } from './deletion-ledger-bucket';

export interface DeletionLedgerCapability {
    state:
        /** Not configured: a restore can only learn of deletions from the old cluster. */
        | 'off'
        /** One of the two variables is missing, or the key cannot be read. */
        | 'misconfigured'
        | 'ok'
        /** A deletion older than fifteen minutes has not reached the bucket. */
        | 'behind'
        | 'unknown';
}

/** The narrow surface this needs. The client is PASSED IN: see `storage-capability.ts`. */
export interface DeletionLedgerReader {
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/** Fifteen runs of a one-minute job. */
const BEHIND_AFTER_MS = 15 * 60_000;

export async function deletionLedgerCapability(
    db: DeletionLedgerReader | null,
    now: Date = new Date(),
): Promise<DeletionLedgerCapability> {
    const { state } = deletionLedgerConfig();
    if (state !== 'on') return { state };
    if (!db) return { state: 'unknown' };
    try {
        const rows = await db.$queryRawUnsafe<Array<{ behind: boolean }>>(
            `SELECT (EXISTS (SELECT 1 FROM "DeletionLedgerEntry" WHERE "sentAt" IS NULL AND "createdAt" < $2)
                  OR EXISTS (SELECT 1 FROM (${MISSING_ENTRIES_SQL}) missing WHERE "at" < $2)) AS "behind"`,
            deletionLedgerHorizon(now), new Date(now.getTime() - BEHIND_AFTER_MS),
        );
        const behind = rows?.[0]?.behind;
        return { state: typeof behind !== 'boolean' ? 'unknown' : behind ? 'behind' : 'ok' };
    } catch {
        return { state: 'unknown' };
    }
}
