/**
 * Every minute: note the deletions the ledger does not have, and send what has
 * not been sent (#3762). The design is in `@/lib/privacy/deletion-ledger`.
 *
 * An entry is stamped `sentAt` only after the bucket answered 2xx, so a failure
 * of any kind is a retry on the next run. An answer that was lost means a second
 * copy, which is harmless.
 */
import { randomUUID } from 'node:crypto';

import prisma from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { recordDeletionLedgerFailure } from '@/lib/observability/metrics';
import {
    deletionLedgerHorizon,
    MISSING_ENTRIES_SQL,
    type DeletionLedgerKind,
} from '@/lib/privacy/deletion-ledger';
import {
    deletionLedgerConfig,
    LedgerWriteError,
    openLedgerWriter,
    type LedgerWriter,
} from '@/lib/privacy/deletion-ledger-bucket';

import type { DeletionLedgerPayload, JobRunResult } from './types';

const BATCH = 200;
/** The bucket is either there or not, so a run gives up early and comes back. */
const GIVE_UP_AFTER = 3;

export interface LedgerRun {
    readonly noted: number;
    readonly sent: number;
    readonly failed: number;
}

export async function noteMissingDeletions(now: Date): Promise<number> {
    const horizon = deletionLedgerHorizon(now);
    // One statement, so it sees one moment: a cancellation is recognised by a
    // noted request the account no longer has.
    const noted = await prisma.$executeRawUnsafe(
        `INSERT INTO "DeletionLedgerEntry" ("id", "kind", "subjectId", "at", "requestedAt", "createdAt")
         SELECT gen_random_uuid()::text, m."kind", m."subjectId", m."at", m."requestedAt", $2::timestamp(3)
           FROM (${MISSING_ENTRIES_SQL}) m
         ON CONFLICT DO NOTHING`,
        horizon, now,
    );
    // Sent, and older than any backup. A request, or a farm's deletion, is kept
    // while it can still be taken back and nothing later is noted for it,
    // because that is recognised from this entry and may come at any age. The
    // one that takes it back can carry the same time, so it is known by name:
    // the two must go together, or it would be noted and sent again for ever.
    await prisma.$executeRaw`
        DELETE FROM "DeletionLedgerEntry" l
         WHERE l."at" < ${horizon} AND l."sentAt" IS NOT NULL
           AND (l."kind" NOT IN ('DELETION_REQUESTED', 'FARM_DELETED')
                OR EXISTS (SELECT 1 FROM "DeletionLedgerEntry" n
                            WHERE n."subjectId" = l."subjectId"
                              AND (n."at" > l."at" OR n."requestedAt" >= l."at"))
                OR NOT (EXISTS (SELECT 1 FROM "User" u
                                 WHERE u."id" = l."subjectId" AND u."pseudonymisedAt" IS NULL)
                        OR EXISTS (SELECT 1 FROM "Tenant" t
                                    WHERE t."id" = l."subjectId" AND t."erasedAt" IS NULL)))`;
    return noted;
}

/**
 * Not configured: nothing will be sent and nothing is noted, so an entry older
 * than any backup is of no use, sent or not. A request still pending is noted
 * again if the ledger is turned on.
 */
export async function dropOldEntriesWhileIdle(now: Date): Promise<void> {
    await prisma.deletionLedgerEntry.deleteMany({ where: { at: { lt: deletionLedgerHorizon(now) } } });
}

/** Fewest attempts first, so an entry that keeps failing holds up no other. */
export async function sendPendingEntries(write: LedgerWriter): Promise<{ sent: number; failed: number }> {
    const pending = await prisma.deletionLedgerEntry.findMany({
        where: { sentAt: null },
        orderBy: [{ attempts: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        take: BATCH,
    });
    let sent = 0;
    let failed = 0;
    for (const entry of pending) {
        try {
            await write({
                kind: entry.kind as DeletionLedgerKind,
                subjectId: entry.subjectId,
                at: entry.at,
                requestedAt: entry.requestedAt,
            });
        } catch (err) {
            failed += 1;
            await prisma.deletionLedgerEntry.updateMany({
                where: { id: entry.id }, data: { attempts: { increment: 1 } },
            });
            reportFailure(err, { entryId: entry.id, attempts: entry.attempts + 1 });
            if (failed >= GIVE_UP_AFTER) break;
            continue;
        }
        await prisma.deletionLedgerEntry.updateMany({ where: { id: entry.id }, data: { sentAt: new Date() } });
        sent += 1;
    }
    return { sent, failed };
}

function reportFailure(err: unknown, fields: Record<string, unknown>): void {
    const known = err instanceof LedgerWriteError ? err : null;
    recordDeletionLedgerFailure(known?.step ?? 'unknown');
    logger.error('deletion-ledger.write_failed', {
        component: 'deletion-ledger',
        step: known?.step ?? 'unknown',
        status: known?.status ?? null,
        ...fields,
        // Nothing is lost: the entry stays unsent and the next run takes it.
        willRetry: true,
    });
}

/** Once per process: a line a minute would say nothing new. */
let saidWhyIdle = false;

export async function runDeletionLedger(
    _payload: DeletionLedgerPayload = {},
    now: Date = new Date(),
): Promise<{ result: JobRunResult }> {
    const jobRunId = `dl-${randomUUID()}`;
    const startedAt = new Date();
    const config = deletionLedgerConfig();
    let run: LedgerRun = { noted: 0, sent: 0, failed: 0 };

    if (config.state !== 'on') {
        if (!saidWhyIdle) {
            saidWhyIdle = true;
            const fields = { component: 'deletion-ledger', state: config.state };
            if (config.state === 'off') logger.info('deletion-ledger.off', fields);
            else logger.error('deletion-ledger.misconfigured', fields);
        }
        await dropOldEntriesWhileIdle(now);
    } else {
        const noted = await noteMissingDeletions(now);
        run = { noted, sent: 0, failed: 0 };
        // Asked first, so an idle minute makes no call to Google.
        if (await prisma.deletionLedgerEntry.count({ where: { sentAt: null } }) > 0) {
            try {
                run = { noted, ...(await sendPendingEntries(await openLedgerWriter(config))) };
            } catch (err) {
                // No token: nothing was tried, so no entry is charged an attempt.
                if (!(err instanceof LedgerWriteError)) throw err;
                run = { noted, sent: 0, failed: 1 };
                reportFailure(err, {});
            }
            logger.info('deletion-ledger.run', { component: 'deletion-ledger', jobRunId, ...run });
        }
    }

    const completedAt = new Date();
    return {
        result: {
            jobName: 'deletion-ledger',
            jobRunId,
            // An unreachable bucket is the finding, not a failed run.
            success: true,
            startedAt: startedAt.toISOString(),
            completedAt: completedAt.toISOString(),
            durationMs: completedAt.getTime() - startedAt.getTime(),
            itemsScanned: run.sent + run.failed,
            itemsActioned: run.sent,
            itemsSkipped: run.failed,
            details: { state: config.state, ...run },
        },
    };
}
