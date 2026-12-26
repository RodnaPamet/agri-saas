/**
 * Past the sender's daily email limit a message is still delivered in the app,
 * and exactly the emails the budget allows are queued, also when sends overlap.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { sendExchangeMessage } from '@/app-layer/usecases/exchange-messaging';
import { takeExchangeEmail } from '@/app-layer/notifications/exchange-email-limit';
import { clearAllRateLimits } from '@/lib/security/rate-limit';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const raw = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `eel-${randomUUID().slice(0, 8)}`;
const SELLER = `${TAG}-seller`;
const BUYER = `${TAG}-buyer`;
const SENDER = `${TAG}-sender`;
const OTHER_SENDER = `${TAG}-other`;
const ADMINS = [`${TAG}-admin-a`, `${TAG}-admin-b`];
let listingId = '';

/** A new conversation, because one thread mails an address once a day anyway. */
async function thread(): Promise<string> {
    const { id } = await raw.exchangeThread.create({
        data: { listingId, inquirerTenantId: BUYER, inquirerUserId: `${TAG}-p-${randomUUID()}` },
    });
    return id;
}

const send = async (userId: string, threadId: string) =>
    sendExchangeMessage(makeRequestContext('OWNER', { tenantId: BUYER, tenantSlug: BUYER, userId }), threadId, 'Още ли е налично?');

/** The fan-out runs after the commit and is not awaited by the send. */
async function settled(bells: number) {
    let last = '';
    for (let i = 0; i < 100; i += 1) {
        const now = {
            bells: await raw.notification.count({ where: { tenantId: SELLER } }),
            emails: await raw.notificationOutbox.count({ where: { tenantId: SELLER } }),
        };
        // Every bell, then two equal readings: the emails follow the bells.
        if (now.bells >= bells && JSON.stringify(now) === last) return now;
        last = JSON.stringify(now);
        await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`the fan-out did not settle: ${last}`);
}

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await raw.tenant.createMany({ data: [SELLER, BUYER].map((id) => ({ id, name: id, slug: id })) });
    await raw.user.createMany({
        data: [SENDER, OTHER_SENDER, ...ADMINS].map((id) => ({ id, email: `${id}@example.test`, emailHash: `h-${id}` })),
    });
    await raw.tenantMembership.createMany({
        data: [
            ...[SENDER, OTHER_SENDER].map((userId) => ({ tenantId: BUYER, userId, role: 'OWNER' as const, status: 'ACTIVE' as const })),
            ...ADMINS.map((userId) => ({ tenantId: SELLER, userId, role: 'ADMIN' as const, status: 'ACTIVE' as const })),
        ],
    });
    listingId = (
        await raw.exchangeListing.create({
            data: {
                sellerTenantId: SELLER, sellerUserId: ADMINS[0], side: 'SELL', commodity: 'Wheat',
                quantityTonnes: 25, regionCode: 'BG-16', regionName: 'Plovdiv', lat: 42.15, lon: 24.75,
            },
        })
    ).id;
});

beforeEach(() => clearAllRateLimits());

afterAll(async () => {
    // Users and tenants stay: append-only audit rows reference them.
    clearAllRateLimits();
    await raw.$disconnect();
});

describeFn('exchange emails per sender', () => {
    it('queues exactly the emails left in the budget across overlapping sends', async () => {
        const threads = await Promise.all(Array.from({ length: 4 }, thread));
        for (let i = 0; i < 47; i += 1) await takeExchangeEmail(SENDER);

        // Four conversations, two admins: eight emails wanted, three left.
        const sent = await Promise.all(threads.map((id) => send(SENDER, id)));
        expect(sent.every((m) => m.id && !m.replayed)).toBe(true);
        expect(await settled(8)).toEqual({ bells: 8, emails: 3 });
        expect(await raw.exchangeMessage.count({ where: { threadId: { in: threads } } })).toBe(4);
    });

    it('a second sender is unaffected, and a repeat in one thread costs nothing', async () => {
        for (let i = 0; i < 50; i += 1) await takeExchangeEmail(SENDER);
        const before = await settled(8);
        const id = await thread();

        await send(OTHER_SENDER, id);
        expect(await settled(before.bells + 2)).toEqual({ bells: before.bells + 2, emails: before.emails + 2 });
        await send(OTHER_SENDER, id);
        expect(await settled(before.bells + 4)).toEqual({ bells: before.bells + 4, emails: before.emails + 2 });

        // Two units used, not four: 48 are left.
        let left = 0;
        while (await takeExchangeEmail(OTHER_SENDER)) left += 1;
        expect(left).toBe(48);
    });
});
