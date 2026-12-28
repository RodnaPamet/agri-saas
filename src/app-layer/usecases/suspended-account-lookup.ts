/**
 * The account id and the reason of a suspended person, from their email
 * address (#3832). For the operator, through `dist/ops.mjs lookup-suspended`;
 * no route serves it, because "is this address suspended here" is not a
 * question a browser may ask.
 *
 * Read-only. The address goes through the app's own lookup hash and the reason
 * through the app's own field decryption: `suspended-erasure-cancel.md` forbids
 * redoing either by hand, because a hand-rolled match that misses reads as "no
 * such account".
 */
import prisma from '@/lib/prisma';
import { hashForLookupCandidates, isEncryptedValue } from '@/lib/security/encryption';

export type SuspendedAccountLookup =
    | { readonly found: 'no-account' }
    | { readonly found: 'not-suspended' }
    /** Suspended, and the reason is null when none is recorded or readable. */
    | { readonly found: 'suspended'; readonly userId: string; readonly reason: string | null };

/**
 * How long before `suspendedAt` its decision may be stamped. A decision on a
 * notice is written first, in the same transaction, so by at most that
 * transaction's 5 seconds.
 */
const SAME_DECISION_MS = 10_000;

export async function lookupSuspendedAccount(email: string): Promise<SuspendedAccountLookup> {
    const user = await prisma.user.findFirst({
        // Both hashes while the lookup key is being rotated.
        where: { emailHash: { in: hashForLookupCandidates(email) } },
        select: { id: true, suspendedAt: true },
    });
    if (!user) return { found: 'no-account' };
    if (!user.suspendedAt) return { found: 'not-suspended' };

    /**
     * Two ways a suspension is recorded. One a moderator starts names the
     * account. One that decides a NOTICE names the reported content instead, so
     * only the statement sent to this person says whose access it took.
     *
     * Decisions from before THIS suspension are left out. If its own statement
     * was never written, the newest one left would be a suspension since
     * lifted, and the runbook has the operator suspend again with this reason.
     */
    const statements = await prisma.statementOfReasons.findMany({
        where: { recipientUserId: user.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { actionId: true },
    });
    const action = await prisma.moderationAction.findFirst({
        where: {
            actionKind: { in: ['ACCOUNT_SUSPENDED', 'ACCOUNT_TERMINATED'] },
            createdAt: { gte: new Date(user.suspendedAt.getTime() - SAME_DECISION_MS) },
            OR: [
                { subjectKind: 'ACCOUNT', subjectId: user.id },
                { id: { in: statements.map((s) => s.actionId) } },
            ],
        },
        orderBy: { createdAt: 'desc' },
        select: { rationale: true },
    });
    // A value the app could not decrypt comes back as the stored text.
    const reason = action && !isEncryptedValue(action.rationale) ? action.rationale : null;
    return { found: 'suspended', userId: user.id, reason: reason || null };
}
