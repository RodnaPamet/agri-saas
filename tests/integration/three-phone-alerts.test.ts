/**
 * The three notifications the owner sent to the phone on 2026-12-28 (#2929),
 * against a real database: a new message in «Борса», a rent contract about to
 * expire, a grain delivery period about to end.
 *
 * What is asserted is the job each producer QUEUES and for whom. Preference,
 * quiet hours and devices are decided in `push-send`, which has its own suite.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient, Role } from '@prisma/client';

const mockEnqueue = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: (...a: unknown[]) => mockEnqueue(...a),
}));

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { createTenant, createUser } from '../helpers/factories';
import { makeRequestContext } from '../helpers/make-context';
import { sendExchangeMessage } from '@/app-layer/usecases/exchange-messaging';
import { runLeaseExpirySweep } from '@/app-layer/jobs/lease-expiry-sweep';
import { runContractDeliveryWindowSweep } from '@/app-layer/jobs/contract-delivery-window-sweep';

jest.setTimeout(120_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;

interface Push {
    tenantId: string;
    recipientUserId: string;
    title: string;
    body: string;
    link: string;
    collapseKey: string;
}

/** Every push queued since the last call, by recipient. */
function takePushes(): Push[] {
    const calls = mockEnqueue.mock.calls.map(([job, payload]) => {
        expect(job).toBe('push-send');
        return payload as Push;
    });
    mockEnqueue.mockClear();
    return calls.sort((a, b) => a.recipientUserId.localeCompare(b.recipientUserId));
}
const toldTo = (pushes: Push[]) => pushes.map((p) => p.recipientUserId).sort();

/** Words no copy string holds by accident. */
const SECRET = 'Тайнатекст ZZQX';

describeFn('the three phone alerts (#2929)', () => {
    const prisma = prismaTestClient() as PrismaClient;
    const run = randomUUID().slice(0, 8);

    async function person(tenantId: string, role: Role, over: Record<string, unknown> = {}): Promise<string> {
        const id = `u-${randomUUID()}`;
        await createUser(prisma, { id, email: `${id}@test.local`, name: SECRET });
        if (Object.keys(over).length > 0) await prisma.user.update({ where: { id }, data: over });
        await prisma.tenantMembership.create({ data: { tenantId, userId: id, role, status: 'ACTIVE' } });
        return id;
    }
    async function farm(label: string): Promise<{ id: string; slug: string }> {
        const id = randomUUID();
        const slug = `p29-${label}-${run}-${id.slice(0, 4)}`;
        await createTenant(prisma, { id, slug });
        return { id, slug };
    }

    beforeEach(() => {
        mockEnqueue.mockReset();
        mockEnqueue.mockResolvedValue(undefined);
    });
    afterAll(async () => {
        await prisma.$disconnect();
    });

    describe('a new message in «Борса»', () => {
        /** Buyer writes to a seller's farm. The seller is an EDITOR; the owner reads English. */
        async function deal(sellerRole: Role = 'EDITOR') {
            const sellerFarm = await farm('seller');
            const buyerFarm = await farm('buyer');
            const seller = await person(sellerFarm.id, sellerRole);
            const owner = await person(sellerFarm.id, 'OWNER', { uiLanguage: 'en' });
            const buyer = await person(buyerFarm.id, 'OWNER');
            const listing = await prisma.exchangeListing.create({
                data: {
                    sellerTenantId: sellerFarm.id, sellerUserId: seller, side: 'SELL', commodity: SECRET,
                    quantityTonnes: 25, regionCode: 'BG-16', regionName: 'Plovdiv', lat: 42.15, lon: 24.75,
                },
            });
            const thread = await prisma.exchangeThread.create({
                data: { listingId: listing.id, inquirerTenantId: buyerFarm.id, inquirerUserId: buyer },
            });
            const send = (userId = buyer, tenantId = buyerFarm.id, key?: string) =>
                sendExchangeMessage(makeRequestContext('OWNER', { userId, tenantId }), thread.id, SECRET, key);
            const bells = () => prisma.notification.count({ where: { tenantId: sellerFarm.id } });
            return { sellerFarm, buyerFarm, seller, owner, buyer, thread, send, bells };
        }

        it('tells each person in their own language, and opens the conversation', async () => {
            const d = await deal();
            await d.send();
            const pushes = takePushes();
            expect(toldTo(pushes)).toEqual([d.owner, d.seller].sort());
            const link = `/t/${d.sellerFarm.slug}/exchange/threads/${d.thread.id}`;
            expect(pushes.find((p) => p.recipientUserId === d.seller)).toEqual({
                tenantId: d.sellerFarm.id, recipientUserId: d.seller, link,
                title: 'Ново съобщение',
                body: 'Имате ново съобщение в „Борса“. Отворете, за да го прочетете.',
                collapseKey: `exchange-${d.thread.id}`,
            });
            expect(pushes.find((p) => p.recipientUserId === d.owner)).toMatchObject({
                title: 'New message', body: 'You have a new message in Exchange. Open to read it.', link,
            });
            // Message text, crop and every person's name are all SECRET here.
            expect(JSON.stringify(pushes)).not.toContain('ZZQX');
        });

        it('several messages in a row share one banner, and a re-sent one adds nothing', async () => {
            const d = await deal();
            await d.send(d.buyer, d.buyerFarm.id, 'k1');
            await d.send();
            expect(new Set(takePushes().map((p) => p.collapseKey))).toEqual(new Set([`exchange-${d.thread.id}`]));
            await expect(d.send(d.buyer, d.buyerFarm.id, 'k1')).resolves.toMatchObject({ replayed: true });
            expect(takePushes()).toEqual([]);
        });

        it('the seller answering tells the buyer, not themselves', async () => {
            const d = await deal();
            await d.send(d.seller, d.sellerFarm.id);
            expect(toldTo(takePushes())).toEqual([d.buyer]);
        });

        it('never tells the writer, who is a member of both farms', async () => {
            const d = await deal();
            await prisma.tenantMembership.create({
                data: { tenantId: d.sellerFarm.id, userId: d.buyer, role: 'ADMIN', status: 'ACTIVE' },
            });
            await d.send();
            expect(toldTo(takePushes())).toEqual([d.owner, d.seller].sort());
        });

        it.each(['the recipient blocked the writer', 'the writer blocked the recipient'])(
            'tells nobody across a person block: %s', async (which) => {
                const d = await deal();
                const [blockerUserId, blockedUserId] = which.startsWith('the recipient')
                    ? [d.owner, d.buyer] : [d.buyer, d.owner];
                await prisma.userBlock.create({ data: { blockerUserId, blockedUserId } });
                await d.send();
                expect(toldTo(takePushes())).toEqual([d.seller]);
                // Control: the blocked pair's row is still written, so this is
                // the push refusing and not a fan-out that lost them.
                expect(await d.bells()).toBe(2);
            },
        );

        it('a colleague writing for a person the recipient blocked tells them nothing', async () => {
            const d = await deal();
            const colleague = await person(d.buyerFarm.id, 'ADMIN');
            await prisma.userBlock.create({ data: { blockerUserId: d.owner, blockedUserId: d.buyer } });
            await d.send(colleague);
            expect(toldTo(takePushes())).toEqual([d.seller]);
        });

        it('a refused message (the seller blocked the buyer) tells nobody', async () => {
            const d = await deal();
            await prisma.userBlock.create({ data: { blockerUserId: d.seller, blockedUserId: d.buyer } });
            await expect(d.send()).rejects.toThrow();
            expect(takePushes()).toEqual([]);
        });

        it('a MECHANISATOR cannot open «Борса», so is not told', async () => {
            const d = await deal('MECHANISATOR');
            await d.send();
            expect(toldTo(takePushes())).toEqual([d.owner]);
            expect(await d.bells()).toBe(2);
        });

        it('a suspended or leaving account is not told', async () => {
            const d = await deal();
            const now = new Date();
            await person(d.sellerFarm.id, 'ADMIN', { suspendedAt: now });
            await person(d.sellerFarm.id, 'ADMIN', { deletionRequestedAt: now });
            await d.send();
            expect(toldTo(takePushes())).toEqual([d.owner, d.seller].sort());
        });

        it('a farm with «Борса» switched off is not told', async () => {
            const d = await deal();
            await prisma.tenantModuleSettings.create({
                data: { tenantId: d.sellerFarm.id, enabledModules: ['JOURNAL'] },
            });
            await d.send();
            expect(takePushes()).toEqual([]);
            expect(await d.bells()).toBe(2);
        });

        it('an owner who blocked their own seller still hears about the buyer; the reverse is silent', async () => {
            const d = await deal();
            const block = await prisma.userBlock.create({ data: { blockerUserId: d.owner, blockedUserId: d.seller } });
            await d.send();
            expect(toldTo(takePushes())).toEqual([d.owner, d.seller].sort());
            // The seller's block hides the thread from the owner.
            await prisma.userBlock.delete({ where: { id: block.id } });
            await prisma.userBlock.create({ data: { blockerUserId: d.seller, blockedUserId: d.owner } });
            await d.send();
            expect(toldTo(takePushes())).toEqual([d.seller]);
        });

        it('a queue that never answers does not hold the sender, nor their email', async () => {
            const d = await deal();
            mockEnqueue.mockImplementation(() => new Promise(() => {}));
            const started = Date.now();
            await d.send();
            expect(Date.now() - started).toBeLessThan(4_000);
            expect(mockEnqueue).toHaveBeenCalledTimes(2);
            expect(await prisma.notificationOutbox.count({ where: { tenantId: d.sellerFarm.id } })).toBe(2);
        });

        it('a queue that is down fails neither the message nor the other person', async () => {
            const d = await deal();
            mockEnqueue.mockRejectedValueOnce(new Error('redis down'));
            await expect(d.send()).resolves.toMatchObject({ replayed: false });
            expect(mockEnqueue).toHaveBeenCalledTimes(2);
        });
    });

    describe('the two sweeps', () => {
        const NOW = new Date('2026-12-28T07:00:00.000Z');
        const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

        async function staff(tenantId: string) {
            const owner = await person(tenantId, 'OWNER');
            const admin = await person(tenantId, 'ADMIN', { uiLanguage: 'en' });
            for (const role of ['EDITOR', 'READER', 'MECHANISATOR'] as const) await person(tenantId, role);
            return { owner, admin };
        }
        async function lease(tenantId: string, days: number) {
            const location = await prisma.location.create({ data: { tenantId, name: SECRET } });
            const parcel = await prisma.parcel.create({ data: { tenantId, locationId: location.id, name: SECRET } });
            await prisma.parcelLease.create({
                data: { tenantId, parcelId: parcel.id, lessorName: SECRET, endDate: inDays(days) },
            });
        }
        async function contract(tenantId: string, days: number) {
            await prisma.contract.create({
                data: {
                    tenantId, counterparty: SECRET, commodity: 'wheat', volumeTonnes: 777,
                    status: 'ACTIVE', deliveryEnd: inDays(days),
                },
            });
        }
        const kinds = {
            rent: {
                add: lease,
                sweep: (tenantId: string) => runLeaseExpirySweep({ tenantId, now: NOW }),
                key: 'lease-expiry',
                one: ['Изтичащ договор за наем', 'Имате договор за наем, който скоро изтича. Вижте го в „Известия“.'],
                many: ['Изтичащи договори за наем', 'Имате договори за наем, които скоро изтичат. Вижте ги в „Известия“.'],
                enOne: ['Lease expiring', 'You have a lease that expires soon. See it in Notifications.'],
            },
            delivery: {
                add: contract,
                sweep: (tenantId: string) => runContractDeliveryWindowSweep({ tenantId, now: NOW }),
                key: 'contract-delivery',
                one: ['Наближаващ срок за доставка', 'Срокът за доставка по Ваш договор за зърно скоро изтича. Вижте го в „Известия“.'],
                many: ['Наближаващи срокове за доставка', 'Сроковете за доставка по Ваши договори за зърно скоро изтичат. Вижте ги в „Известия“.'],
                enOne: ['Delivery window approaching', 'The delivery window of one of your grain contracts ends soon. See it in Notifications.'],
            },
        };

        describe.each(Object.keys(kinds) as (keyof typeof kinds)[])('%s', (name) => {
            const kind = kinds[name];

            it('tells the owner and the administrators once, each in their language', async () => {
                const f = await farm(name);
                const { owner, admin } = await staff(f.id);
                await kind.add(f.id, 5);
                await kind.sweep(f.id);
                const pushes = takePushes();
                const common = { tenantId: f.id, link: `/t/${f.slug}/notifications`, collapseKey: `${kind.key}-${f.id}` };
                expect(pushes).toHaveLength(2);
                expect(pushes).toEqual(expect.arrayContaining([
                    { ...common, recipientUserId: owner, title: kind.one[0], body: kind.one[1] },
                    { ...common, recipientUserId: admin, title: kind.enOne[0], body: kind.enOne[1] },
                ]));
                expect(JSON.stringify(pushes)).not.toMatch(/ZZQX|777/);

                await kind.sweep(f.id);
                expect(takePushes()).toEqual([]);
            });

            it('several contracts are ONE push; a contract added later is a new one', async () => {
                const f = await farm(name);
                const owner = await person(f.id, 'OWNER');
                for (const days of [3, 4, 5]) await kind.add(f.id, days);
                await kind.sweep(f.id);
                expect(takePushes()).toEqual([
                    expect.objectContaining({ recipientUserId: owner, title: kind.many[0], body: kind.many[1] }),
                ]);
                // Control: the list still has a row for each.
                expect(await prisma.notification.count({ where: { tenantId: f.id } })).toBe(3);

                await kind.add(f.id, 6);
                await kind.sweep(f.id);
                expect(takePushes()).toEqual([expect.objectContaining({ title: kind.one[0], body: kind.one[1] })]);
            });

            it('runs that overlap push once between them', async () => {
                const f = await farm(name);
                await person(f.id, 'OWNER');
                await kind.add(f.id, 5);
                await Promise.all([kind.sweep(f.id), kind.sweep(f.id), kind.sweep(f.id), kind.sweep(f.id)]);
                expect(takePushes()).toHaveLength(1);
            });

            it('a deleted farm is told nothing', async () => {
                const f = await farm(name);
                await person(f.id, 'OWNER');
                await kind.add(f.id, 5);
                await prisma.tenant.update({ where: { id: f.id }, data: { deletedAt: NOW } });
                await kind.sweep(f.id);
                expect(takePushes()).toEqual([]);
            });

            it('a queue that is down does not fail the run', async () => {
                const f = await farm(name);
                await person(f.id, 'OWNER');
                await kind.add(f.id, 5);
                mockEnqueue.mockRejectedValue(new Error('redis down'));
                await expect(kind.sweep(f.id)).resolves.toMatchObject({ notified: 1 });
            });
        });

        it('a delivery period already over stays in «Известия» only', async () => {
            const f = await farm('overdue');
            await person(f.id, 'OWNER');
            await contract(f.id, -3);
            await kinds.delivery.sweep(f.id);
            expect(takePushes()).toEqual([]);
            expect(await prisma.notification.count({ where: { tenantId: f.id } })).toBe(1);
        });

        it('a farm with the grain screens switched off gets the row and no push', async () => {
            const f = await farm('nograin');
            await person(f.id, 'OWNER');
            await contract(f.id, 5);
            await prisma.tenantModuleSettings.create({ data: { tenantId: f.id, enabledModules: ['JOURNAL'] } });
            await kinds.delivery.sweep(f.id);
            expect(takePushes()).toEqual([]);
            expect(await prisma.notification.count({ where: { tenantId: f.id } })).toBe(1);
        });
    });
});
