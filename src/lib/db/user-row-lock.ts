/**
 * Row locks on `User`, and the ONE order they are taken in (#3815).
 *
 * A transaction that locks both a person's `User` row and `TenantMembership`
 * rows takes the `User` row FIRST. The account erasure starts with
 * {@link lockUserRow} and then writes that person's memberships, so a
 * transaction going the other way can wait on it while it waits back, and
 * Postgres aborts one of them (40P01).
 *
 * An audit entry counts: `AuditLog.userId` references `User`, so inserting one
 * takes a key-share lock on the ACTOR's row, which an erasure's FOR UPDATE
 * blocks. That is why the sole-owner handover locks the caller's row up front
 * as well as the candidate's.
 *
 * The farm's audit-chain lock comes after `User` too (#3836): `appendAuditEntry`
 * takes the actor's row, then the chain. So a `FOR UPDATE` below must come
 * before the first audited write of its transaction. After one, it would hold
 * the chain and wait for the person, while that person's own write holds their
 * row and waits for the chain.
 *
 * Waiting is half of it. The erasure may be what was waited for, so the locks a
 * membership-granting verb takes return the row AS LOCKED, and the verb calls
 * {@link refuseErasedAccount}: an erased person's memberships have been ended
 * and nothing comes back to end one granted afterwards.
 */
import type { Prisma } from '@prisma/client';

import { codedForbidden } from '@/lib/errors/types';

type RawTx = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** A `User` row as it stands once the lock is held. */
export interface LockedUser {
    readonly id: string;
    readonly pseudonymisedAt: Date | null;
}

/**
 * Refuse when `userId` was erased, in the words the session gate already uses
 * for an erased account (`isAccountSuspended`).
 */
export function refuseErasedAccount(locked: readonly LockedUser[], userId: string): void {
    if (locked.some((u) => u.id === userId && u.pseudonymisedAt != null)) {
        throw codedForbidden('ACCOUNT_SUSPENDED', 'Your account is suspended.');
    }
}

/**
 * `SELECT … FOR UPDATE` on one `User` row, inside the caller's transaction.
 * The erasure and every verb that can stop it (`cancelAccountDeletion`,
 * `liftSuspension`) take it as their first statement; so does a suspension,
 * before any listing, page or membership.
 */
export async function lockUserRow(tx: RawTx, userId: string): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
}

/**
 * `SELECT … FOR NO KEY UPDATE` on one `User` row: the lock an ordinary UPDATE
 * of it takes, taken early. It waits for an erasure (and makes one wait), but
 * leaves other transactions' foreign keys to this person alone — two people
 * accepting each other's invitations would deadlock on those under FOR UPDATE.
 */
export async function lockUserRowForWrite(tx: RawTx, userId: string): Promise<LockedUser[]> {
    return tx.$queryRaw<LockedUser[]>`SELECT "id", "pseudonymisedAt" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
}

/**
 * `SELECT … FOR SHARE` on several `User` rows, in id order: nobody can
 * suspend, erase or otherwise change them until this transaction ends. Not for
 * a transaction that goes on to UPDATE one of them — two of those would each
 * hold the share the other needs to give up; use
 * {@link lockUserRowForWrite}.
 */
export async function shareLockUserRows(tx: RawTx, userIds: readonly string[]): Promise<LockedUser[]> {
    const ids = [...userIds];
    return tx.$queryRaw<LockedUser[]>`SELECT "id", "pseudonymisedAt" FROM "User" WHERE "id" = ANY(${ids}::text[]) ORDER BY "id" FOR SHARE`;
}

/**
 * Both accounts of a person moving a sign-in from one to the other (#3741),
 * locked `FOR UPDATE` in id order so two such moves cannot deadlock. The
 * erasure's strength, for the erasure's reason: a farm, post or session being
 * written for the account about to close waits, or is seen.
 */
export async function lockUserRows(tx: RawTx, userIds: readonly string[]): Promise<void> {
    const ids = [...userIds];
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ANY(${ids}::text[]) ORDER BY "id" FOR UPDATE`;
}
