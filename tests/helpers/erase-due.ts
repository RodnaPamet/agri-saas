/**
 * Erase an account the way the sweep does: the request must exist and be past
 * the grace period, because `eraseAccount` re-checks both under the row lock
 * and does nothing otherwise. Tests that are about WHAT erasure does, not WHEN,
 * call this rather than `eraseAccount` so the precondition is met explicitly.
 *
 * A request already older than the grace period is left alone, so a test that
 * set its own date keeps it. Uses the same client as `eraseAccount`.
 */
import prisma from '@/lib/prisma';
import { DELETION_GRACE_DAYS, eraseAccount } from '@/app-layer/usecases/account-erasure';

export async function eraseDue(userId: string): ReturnType<typeof eraseAccount> {
    await prisma.$executeRawUnsafe(
        `UPDATE "User" SET "deletionRequestedAt" = NOW() - ($2::int * INTERVAL '1 day')
         WHERE "id" = $1 AND "pseudonymisedAt" IS NULL
           AND ("deletionRequestedAt" IS NULL OR "deletionRequestedAt" > NOW() - ($2::int * INTERVAL '1 day'))`,
        userId, DELETION_GRACE_DAYS + 1,
    );
    return eraseAccount(userId);
}
