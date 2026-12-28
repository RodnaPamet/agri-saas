/**
 * Applying the deletion ledger to a restored database (#3762). Run by an
 * operator through `scripts/reapply-deletions.ts`, before the application
 * starts; no request reaches it. The step is in docs/backup-restore.md.
 *
 * Everything here can be repeated: a deletion that already holds is counted and
 * left alone, and a run that stopped part-way is finished by the next one.
 */
import { invalidateDeletionPendingCache } from '@/lib/auth/deletion-pending';
import { lockUserRow } from '@/lib/db/user-row-lock';
import { internal } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import prisma from '@/lib/prisma';
import { DELETION_GRACE_DAYS } from '@/lib/privacy/deletion-grace';
import {
    planAccount,
    type AccountStep,
    type DeletionLedgerEvent,
    type DeletionLedgerKind,
} from '@/lib/privacy/deletion-ledger';
import { retractedMessageData, retractedPostData } from '@/lib/privacy/retracted-content';
import { getStorageProvider } from '@/lib/storage';

import { eraseAccount, requestAccountDeletionOnTx, restoreListingsAfterCancel } from './account-erasure';

export type ReapplyStep =
    | (Exclude<AccountStep, { do: 'nothing' }> & { readonly id: string })
    | { readonly do: 'retract-message' | 'retract-post'; readonly id: string; readonly at: Date };

export interface ReapplyPlan {
    readonly steps: readonly ReapplyStep[];
    /** Already as the ledger says. */
    readonly alreadyDone: number;
    /** Not in the restored database: created after the recovery point, or since swept. */
    readonly notThere: number;
}

/** Reads only. The dry run is this and nothing else. */
export async function planReapply(events: readonly DeletionLedgerEvent[]): Promise<ReapplyPlan> {
    const steps: ReapplyStep[] = [];
    let alreadyDone = 0;
    let notThere = 0;
    const of = (...kinds: DeletionLedgerKind[]) => events.filter((e) => kinds.includes(e.kind));
    const ids = (some: readonly DeletionLedgerEvent[]) => ({ id: { in: [...new Set(some.map((e) => e.subjectId))] } });

    const retractions = [
        {
            what: 'retract-message' as const, events: of('DM_RETRACTED'),
            read: (where: ReturnType<typeof ids>) =>
                prisma.directMessage.findMany({ where, select: { id: true, deletedAt: true } }),
        },
        {
            what: 'retract-post' as const, events: of('POST_RETRACTED'),
            read: (where: ReturnType<typeof ids>) =>
                prisma.channelPost.findMany({ where, select: { id: true, deletedAt: true } }),
        },
    ];
    for (const r of retractions) {
        const rows = new Map((await r.read(ids(r.events))).map((row) => [row.id, row]));
        // One entry can have two copies in the bucket.
        for (const [id, e] of new Map(r.events.map((x) => [x.subjectId, x]))) {
            const row = rows.get(id);
            if (!row) notThere += 1;
            else if (row.deletedAt) alreadyDone += 1;
            else steps.push({ do: r.what, id, at: e.at });
        }
    }

    const aboutAccounts = of('ERASED', 'DELETION_REQUESTED', 'DELETION_CANCELLED');
    const accounts = new Map((await prisma.user.findMany({
        where: ids(aboutAccounts), select: { id: true, deletionRequestedAt: true, pseudonymisedAt: true },
    })).map((u) => [u.id, u]));
    for (const id of new Set(aboutAccounts.map((e) => e.subjectId))) {
        const user = accounts.get(id);
        if (!user) {
            notThere += 1;
            continue;
        }
        const step = planAccount(user, aboutAccounts.filter((e) => e.subjectId === id));
        if (step.do === 'nothing') alreadyDone += 1;
        else steps.push({ ...step, id });
    }
    return { steps, alreadyDone, notThere };
}

/**
 * Requests pending in the restored database that no record mentions. The ledger
 * notes every pending request it sees, so one it never saw was probably
 * withdrawn while the ledger was off or behind, and leaving it would erase
 * somebody who asked to stay. A person decides; nothing here touches them.
 *
 * `records` is the whole ledger and not a window of it. A request later than
 * its newest record is left out: it is from the last moments before the loss.
 */
export async function findUnconfirmedRequests(records: readonly DeletionLedgerEvent[]): Promise<string[]> {
    const confirmed = new Set(
        records.filter((e) => e.kind === 'DELETION_REQUESTED').map((e) => `${e.subjectId} ${e.at.getTime()}`),
    );
    const newest = new Date(Math.max(...records.map((e) => e.at.getTime())));
    const pending = await prisma.user.findMany({
        where: { deletionRequestedAt: { lte: newest }, pseudonymisedAt: null },
        select: { id: true, deletionRequestedAt: true },
    });
    return pending.filter((u) => !confirmed.has(`${u.id} ${u.deletionRequestedAt!.getTime()}`)).map((u) => u.id);
}

/** Throws when the step did not take effect. */
export async function applyReapplyStep(s: ReapplyStep): Promise<void> {
    switch (s.do) {
        case 'erase': return eraseAgain(s.id);
        case 'request': return requestAgain(s.id, s.at);
        case 'cancel': return cancelAgain(s.id, s.requestedAt);
        case 'retract-message':
        case 'retract-post': return retract(s.do, s.id, s.at);
    }
}

/**
 * Through `eraseAccount` and not a copy of it. That refuses an account whose 30
 * days are not over, and in an older copy they may not be, or the request may
 * be missing. They were over when the account was erased, so the request is
 * dated to match. If the erasure then fails, the daily sweep takes the account.
 */
async function eraseAgain(userId: string): Promise<void> {
    const due = new Date(Date.now() - (DELETION_GRACE_DAYS + 1) * 86_400_000);
    await prisma.$transaction(async (tx) => {
        await lockUserRow(tx, userId);
        // The request first, because it does a part the erasure relies on: it
        // hides the person's listings and takes down a page only they answer for.
        const r = await requestAccountDeletionOnTx(tx, userId, 'SELF', due);
        if (r.alreadyRequested) {
            await tx.user.updateMany({
                where: { id: userId, deletionRequestedAt: { gt: due } }, data: { deletionRequestedAt: due },
            });
        }
    });
    const { applied } = await eraseAccount(userId);
    if (!applied) throw internal('the erasure did not apply');
}

/**
 * The person's own request, at its own time. Who made it is not in the ledger:
 * a closure decided by a moderator after the recovery point is lost with the
 * decision itself, and is taken again from the notice.
 */
async function requestAgain(userId: string, at: Date): Promise<void> {
    await prisma.$transaction(async (tx) => {
        await lockUserRow(tx, userId);
        const r = await requestAccountDeletionOnTx(tx, userId, 'SELF', at);
        if (!r.applied) throw internal('the request did not apply');
        // An earlier request was already there, and was withdrawn before this one
        // was made. If it was a moderator's, this one is not: left as theirs, it
        // would be cleared when they reverse the closure.
        if (r.alreadyRequested) {
            await tx.user.update({
                where: { id: userId }, data: { deletionRequestedAt: at, deletionRequestedBy: 'SELF' },
            });
        }
    });
    await invalidateDeletionPendingCache(userId);
}

/**
 * Not `cancelAccountDeletion`, which asks whether the PERSON may cancel. This
 * one happened: by them, or by a moderator who reversed a closure.
 */
async function cancelAgain(userId: string, requestedAt: Date): Promise<void> {
    await prisma.$transaction(async (tx) => {
        await lockUserRow(tx, userId);
        const { count } = await tx.user.updateMany({
            where: { id: userId, pseudonymisedAt: null, deletionRequestedAt: { lte: requestedAt } },
            data: { deletionRequestedAt: null },
        });
        if (count === 0) throw internal('the cancellation did not apply');
        await restoreListingsAfterCancel(tx, userId);
    });
    await invalidateDeletionPendingCache(userId);
}

async function retract(what: 'retract-message' | 'retract-post', id: string, at: Date): Promise<void> {
    const key = await prisma.$transaction(async (tx) => {
        const args = { where: { id }, select: { attachmentKey: true } };
        const where = { id, deletedAt: null };
        const [row, { count }] = what === 'retract-message'
            ? [await tx.directMessage.findUnique(args),
                await tx.directMessage.updateMany({ where, data: retractedMessageData(at) })]
            : [await tx.channelPost.findUnique(args),
                await tx.channelPost.updateMany({ where, data: retractedPostData(at) })];
        if (count === 0) throw internal('the deletion did not apply');
        return row?.attachmentKey ?? null;
    });
    if (!key) return;
    // Usually gone already: files are in no backup, so the first deletion holds.
    try {
        await getStorageProvider().delete(key);
    } catch (err) {
        logger.warn('deletion-reapply.object_delete_failed', {
            component: 'deletion-reapply', id, error: err instanceof Error ? err.name : 'unknown',
        });
    }
}
