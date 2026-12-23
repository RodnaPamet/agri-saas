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
 */
import type { Prisma } from '@prisma/client';

type RawTx = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * `SELECT … FOR UPDATE` on one `User` row, inside the caller's transaction.
 * The erasure and every verb that can stop it (`cancelAccountDeletion`,
 * `liftSuspension`) take it as their first statement.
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
export async function lockUserRowForWrite(tx: RawTx, userId: string): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
}

/**
 * `SELECT … FOR SHARE` on several `User` rows, in id order: nobody can
 * suspend, erase or otherwise change them until this transaction ends. Not for
 * a transaction that goes on to UPDATE one of them — two of those would each
 * hold the share the other needs to give up; use
 * {@link lockUserRowForWrite}.
 */
export async function shareLockUserRows(tx: RawTx, userIds: readonly string[]): Promise<void> {
    const ids = [...userIds];
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ANY(${ids}::text[]) ORDER BY "id" FOR SHARE`;
}
