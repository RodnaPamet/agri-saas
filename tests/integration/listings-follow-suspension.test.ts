/**
 * A suspended person's listings leave the market, and come back with them
 * (#3851, owner ruling 2026-12-23; #3863 for the closure).
 *
 * The seller here has one listing in every state, because the ruling is as much
 * about what a lift must NOT bring back as about what it must.
 */
import { randomUUID } from 'crypto';

import { cancelAccountDeletion, requestAccountDeletion } from '@/app-layer/usecases/account-erasure';
import { liftSuspension, suspendAccount } from '@/app-layer/usecases/account-suspension';
import { getListing, listActiveListings } from '@/app-layer/usecases/exchange';
import {
    getExchangeThread,
    openExchangeThread,
    sendExchangeMessage,
} from '@/app-layer/usecases/exchange-messaging';
import { actOnNotice } from '@/app-layer/usecases/moderation';
import { lockUserRow } from '@/lib/db/user-row-lock';
import { prisma } from '@/lib/prisma';
import { hashForLookup } from '@/lib/security/encryption';

import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const KEY = { kind: 'platform-key', generation: 'current' } as const;

async function person(): Promise<string> {
    const id = `u-3851-${randomUUID()}`;
    const email = `${id}@example.test`;
    await prisma.user.create({ data: { id, email, emailHash: hashForLookup(email) } });
    return id;
}
async function farm(): Promise<string> {
    const slug = `t-3851-${randomUUID()}`;
    return (await prisma.tenant.create({ data: { name: slug, slug } })).id;
}

const HOUR = 3_600_000;

describeFn('listings follow their seller’s suspension', () => {
    let seller = '';
    let sellerFarm = '';
    let buyerCtx: ReturnType<typeof makeRequestContext>;
    /** Only this suite's rows: the feed is shared across the worker's database. */
    let commodity = '';

    async function listing(over: Record<string, unknown> = {}): Promise<string> {
        const row = await prisma.exchangeListing.create({
            data: {
                sellerTenantId: sellerFarm, sellerUserId: seller, side: 'SELL', kind: 'CULTURE',
                commodity, quantityTonnes: 10, regionCode: 'BG-16', regionName: 'Пловдив',
                lat: 42.1, lon: 24.7, ...over,
            },
            select: { id: true },
        });
        return row.id;
    }
    async function visible(): Promise<string[]> {
        const { rows } = await listActiveListings(buyerCtx, {}, { limit: 100 });
        return rows.filter((r) => r.commodity === commodity).map((r) => r.id).sort();
    }

    beforeEach(async () => {
        seller = await person();
        sellerFarm = await farm();
        commodity = `c-${randomUUID()}`;
        buyerCtx = makeRequestContext('ADMIN', { tenantId: await farm(), userId: await person() });
    });

    it('hides every active listing at once, and lifts exactly those', async () => {
        const a = await listing();
        // Posted for another farm: the ruling is about the PERSON.
        const b = await listing({ sellerTenantId: await farm() });
        const withdrawn = await listing({ status: 'WITHDRAWN' });
        const removed = await listing({ removedByModerationAt: new Date() });
        const lapsed = await listing({ expiresAt: new Date(Date.now() + HOUR) });
        const others = await listing({ sellerUserId: await person() });
        const all = [a, b, lapsed, others].sort();
        expect(await visible()).toEqual(all);

        await suspendAccount({ userId: seller, actor: KEY, reason: 'измама' });
        expect(await visible()).toEqual([others]);
        // A saved link neither opens nor starts a conversation, and both say
        // only «not found».
        await expect(getListing(buyerCtx, a)).rejects.toMatchObject({ code: 'LISTING_NOT_FOUND' });
        await expect(openExchangeThread(buyerCtx, a)).rejects.toMatchObject({ code: 'LISTING_NOT_FOUND' });

        // A colleague withdraws one while the seller is out; another lapses.
        await prisma.exchangeListing.update({ where: { id: b }, data: { status: 'WITHDRAWN' } });
        await prisma.exchangeListing.update({ where: { id: lapsed }, data: { expiresAt: new Date(Date.now() - HOUR) } });

        await liftSuspension({ userId: seller, actor: KEY });
        expect(await visible()).toEqual([a, others].sort());
        const rows = await prisma.exchangeListing.findMany({
            where: { id: { in: [withdrawn, removed] } },
            select: { id: true, status: true, removedByModerationAt: true },
        });
        expect(rows.find((r) => r.id === withdrawn)?.status).toBe('WITHDRAWN');
        expect(rows.find((r) => r.id === removed)?.removedByModerationAt).not.toBeNull();
    }, 60_000);

    it('tells the buyer in an open thread that the seller cannot answer, until the lift', async () => {
        const { id } = await openExchangeThread(buyerCtx, await listing());
        expect((await getExchangeThread(buyerCtx, id)).counterpartyUnavailable).toBe(false);

        await suspendAccount({ userId: seller, actor: KEY, reason: 'измама' });
        expect((await getExchangeThread(buyerCtx, id)).counterpartyUnavailable).toBe(true);
        await expect(sendExchangeMessage(buyerCtx, id, 'Ало?', randomUUID()))
            .rejects.toMatchObject({ code: 'THREAD_COUNTERPARTY_UNAVAILABLE' });

        await liftSuspension({ userId: seller, actor: KEY });
        expect((await getExchangeThread(buyerCtx, id)).counterpartyUnavailable).toBe(false);
    }, 60_000);

    it('reversing a CLOSURE gives the listings back too (#3863)', async () => {
        const id = await listing();
        const report = await prisma.contentReport.create({
            data: { subjectKind: 'LISTING', subjectId: id, reasonCode: 'SCAM_OR_FRAUD' },
        });
        await actOnNotice({
            reportId: report.id, actionKind: 'ACCOUNT_TERMINATED', rationale: 'измама',
            suspendUserId: seller, actor: KEY,
        });
        expect(await visible()).toEqual([]);
        await liftSuspension({ userId: seller, actor: KEY });
        expect(await visible()).toEqual([id]);
    }, 60_000);

    it('keeps the two causes apart when the person had asked to leave themselves', async () => {
        const id = await listing();
        await requestAccountDeletion(seller);
        await suspendAccount({ userId: seller, actor: KEY, reason: 'измама' });
        // Lifting the suspension does not cancel their own request…
        await liftSuspension({ userId: seller, actor: KEY });
        expect(await visible()).toEqual([]);
        // …and cancelling it does.
        await cancelAccountDeletion(seller);
        expect(await visible()).toEqual([id]);

        // The other way round: a cancel does not undo a suspension.
        await requestAccountDeletion(seller);
        await suspendAccount({ userId: seller, actor: KEY, reason: 'измама' });
        await cancelAccountDeletion(seller);
        expect(await visible()).toEqual([]);
    }, 60_000);

    it('covers an account that was suspended before this existed', async () => {
        const id = await listing();
        await prisma.user.update({ where: { id: seller }, data: { suspendedAt: new Date() } });
        expect(await visible()).toEqual([id]);
        await suspendAccount({ userId: seller, actor: KEY, reason: 'измама' });
        expect(await visible()).toEqual([]);
    }, 60_000);

    it('waits for a lift in progress instead of acting on the state before it', async () => {
        const id = await listing();
        await suspendAccount({ userId: seller, actor: KEY, reason: 'измама' });

        // A lift that has cleared the suspension and not yet committed.
        let second!: ReturnType<typeof suspendAccount>;
        await prisma.$transaction(async (tx) => {
            await lockUserRow(tx, seller);
            await tx.user.update({ where: { id: seller }, data: { suspendedAt: null } });
            await tx.exchangeListing.updateMany({
                where: { sellerUserId: seller }, data: { hiddenForSuspensionAt: null },
            });
            second = suspendAccount({ userId: seller, actor: KEY, reason: 'отново' });
            await new Promise((r) => setTimeout(r, 700));
        }, { timeout: 10_000 });

        // Unlocked, it read the old state, answered «already suspended», and
        // hid the listings of somebody whose account was open again.
        expect((await second).alreadySuspended).toBe(false);
        const after = await prisma.user.findUniqueOrThrow({
            where: { id: seller }, select: { suspendedAt: true },
        });
        expect(after.suspendedAt).not.toBeNull();
        await liftSuspension({ userId: seller, actor: KEY });
        expect(await visible()).toEqual([id]);
    }, 60_000);
});
