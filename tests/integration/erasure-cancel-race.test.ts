/**
 * A cancel and the erasure sweep, racing (screening, 2026-12-22).
 *
 * The sweep picks its accounts outside any transaction, so a cancel can land
 * between that read and the erasure. Both take a row lock on `User` as their
 * first statement and re-check under it, so whichever commits first wins and
 * the other sees its result. Each order is forced by holding the lock from a
 * separate connection while the other verb runs:
 *
 *   - CANCEL FIRST: a transaction holds the lock and clears the request; the
 *     erasure, started meanwhile, waits, then finds no request and does
 *     nothing. Without the lock-then-read it would have read the request
 *     before the cancel committed and erased the account anyway.
 *   - ERASURE FIRST: a transaction holds the lock and marks the account
 *     erased; the cancel, started meanwhile, waits, then finds it erased and
 *     reports nothing to cancel. Without its own lock it would have read the
 *     account as pending and cleared the request on an erased account.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { cancelAccountDeletion, eraseAccount } from '@/app-layer/usecases/account-erasure';
import { hashForLookup } from '@/lib/security/encryption';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `ecr-${randomUUID().slice(0, 8)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function dueUser(label: string): Promise<string> {
    const email = `${T}-${label}@example.test`;
    const u = await db.user.create({ data: { email, emailHash: hashForLookup(email) } });
    await db.$executeRawUnsafe(
        `UPDATE "User" SET "deletionRequestedAt" = NOW() - INTERVAL '40 days' WHERE id = $1`, u.id,
    );
    return u.id;
}

/** Hold the row lock, start `other`, give it time to block, then run `change` and commit. */
async function holdLockWhile<T>(userId: string, change: string, other: () => Promise<T>): Promise<T> {
    let pending!: Promise<T>;
    await db.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(`SELECT id FROM "User" WHERE id = $1 FOR UPDATE`, userId);
        pending = other();
        await sleep(500);
        await tx.$executeRawUnsafe(change, userId);
    }, { timeout: 20_000 });
    return pending;
}

describeFn('a cancel racing the erasure sweep', () => {
    afterAll(async () => { await db.$disconnect(); });

    it('cancel commits first: the erasure waits, re-checks, and erases nothing', async () => {
        const id = await dueUser('cancel-first');
        const outcome = await holdLockWhile(
            id, `UPDATE "User" SET "deletionRequestedAt" = NULL WHERE id = $1`, () => eraseAccount(id),
        );
        expect(outcome.applied).toBe(false);
        const row = await db.user.findUnique({ where: { id }, select: { pseudonymisedAt: true, name: true } });
        expect(row!.pseudonymisedAt).toBeNull();
    });

    it('erasure commits first: the cancel waits, re-checks, and cancels nothing', async () => {
        const id = await dueUser('erase-first');
        const outcome = await holdLockWhile(
            id, `UPDATE "User" SET "pseudonymisedAt" = NOW() WHERE id = $1`, () => cancelAccountDeletion(id),
        );
        expect(outcome).toMatchObject({ applied: false, wasRequested: false });
        const row = await db.user.findUnique({ where: { id }, select: { deletionRequestedAt: true } });
        // The request was NOT cleared on an account that is already erased.
        expect(row!.deletionRequestedAt).not.toBeNull();
    });

    it('control: with nothing racing, the same erasure applies', async () => {
        const id = await dueUser('control');
        expect((await eraseAccount(id)).applied).toBe(true);
    });

    it('a request inside the grace period is not erased, even if asked directly', async () => {
        const email = `${T}-young@example.test`;
        const u = await db.user.create({ data: { email, emailHash: hashForLookup(email) } });
        await db.$executeRawUnsafe(`UPDATE "User" SET "deletionRequestedAt" = NOW() WHERE id = $1`, u.id);
        expect((await eraseAccount(u.id)).applied).toBe(false);
    });
});
