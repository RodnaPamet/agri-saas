/**
 * P9.10 — what one post COSTS, measured in statements, against a 2,000-member
 * channel (#1200's standing rule: "one publish per post; no per-member DB
 * reads in loops (query-shape D1)").
 *
 * ## Why a count and not a guard
 *
 * `query-shape-guardrails` D1 refuses a Prisma read lexically inside a loop.
 * That is a statement about SOURCE TEXT, and the property #1200 states is
 * about COST: a post to a 2,000-member channel must not cost more than a post
 * to a 5-member one. A per-member read hidden one hop away (a helper called
 * inside a `for`, a `Promise.all(members.map(...))`) passes D1 and fails the
 * property, and only executing the path can tell the two apart. So this file
 * counts every statement the app's `pg` client sends while one usecase call is
 * in flight, and compares the count across channel SIZE and mention COUNT.
 *
 * ## What "one publish per post" means in this design, measured
 *
 * There is no channel-topic broadcast at all. `queueChannelActivityNotify`
 * publishes on `channel-activity:<userId>` for the people a post is FOR — its
 * mentions (≤5) and a reply's parent author — and nothing for an ordinary
 * post, which would otherwise make every member reachable by anybody who
 * joined. So the assertions are:
 *
 *   - an ordinary post publishes ZERO events and enqueues ZERO pushes, whether
 *     the channel has 5 members or 2,000;
 *   - a post mentioning k people publishes exactly k and enqueues exactly k —
 *     one per addressed PERSON, never per member;
 *   - and its statement count does not move with k: the recipients' languages
 *     and the membership/block filters are each ONE `in:` read (batched), so a
 *     fifth mention costs a push job, not a query.
 *
 * ## The instrument is proved before it is trusted
 *
 * A spy that counts nothing reports every comparison equal — `0 === 0` — and
 * that is the vacuous pass this whole phase is about. So the first case
 * asserts the counter SEES the app client (non-zero for a real call) and that
 * a deliberate per-member loop of N reads moves it by at least N. Without that
 * control, "equal across sizes" and "not measuring" are the same reading.
 *
 * `enqueue` is mocked for the reason `channel-mention-notifies` gives: the
 * test job sets no `REDIS_URL`, so a real BullMQ enqueue cannot run here, and
 * what matters is how MANY jobs a post produces.
 */
const enqueueMock = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: (...a: unknown[]) => enqueueMock(...a),
}));

import pg from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { postToChannel, readChannelFeed } from '@/app-layer/usecases/channels';
import { prisma as appPrisma } from '@/lib/prisma';
import * as bus from '@/lib/notifications/notification-bus';
import type { UserContext } from '@/app-layer/types';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

/** P9.10's criterion: "a 2,000-member channel". */
const LARGE_MEMBERS = 2_000;
const SMALL_MEMBERS = 5;

const RUN = randomUUID().slice(0, 8);
const AUTHOR = `u-p910fan-author-${RUN}`;
/** Five real-looking members to mention — CHANNEL_MENTION_MAX. */
const MENTIONABLE = Array.from({ length: 5 }, (_, i) => `u-p910fan-m${i}-${RUN}`);

let small = '';
let large = '';

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

/**
 * Every statement the `pg` driver sends while `fn` runs.
 *
 * `Client.prototype.query` is where both `Pool.query` and a checked-out
 * client end up, so the spy sees the app's adapter pool and this file's own
 * client alike — which is why nothing else runs inside the window.
 */
async function countStatements<T>(fn: () => Promise<T>): Promise<{ n: number; result: T }> {
    const spy = jest.spyOn(pg.Client.prototype, 'query');
    try {
        const result = await fn();
        return { n: spy.mock.calls.length, result };
    } finally {
        spy.mockRestore();
    }
}

/** Publishes and enqueues while `fn` runs, beside the statement count. */
async function measure<T>(fn: () => Promise<T>) {
    const publishSpy = jest.spyOn(bus, 'publishChannelActivityEvent');
    // Every OTHER bus address too: a broadcast that moved to the tenant or the
    // person address would otherwise leave the channel-activity count at zero
    // and read as "no fan-out".
    const personSpy = jest.spyOn(bus, 'publishPersonEvent');
    const tenantSpy = jest.spyOn(bus, 'publishNotificationEvent');
    enqueueMock.mockClear();
    try {
        const { n } = await countStatements(fn);
        return {
            statements: n,
            publishes: publishSpy.mock.calls.length + personSpy.mock.calls.length + tenantSpy.mock.calls.length,
            activityPublishes: publishSpy.mock.calls.length,
            enqueues: enqueueMock.mock.calls.length,
        };
    } finally {
        publishSpy.mockRestore();
        personSpy.mockRestore();
        tenantSpy.mockRestore();
    }
}

async function makeChannel(members: number): Promise<string> {
    const c = await db.channel.create({
        data: { key: `crop:p910fan-${members}-${RUN}`, nameBg: 'Товар', nameEn: 'Load', kind: 'CROP' },
        select: { id: true },
    });
    // `ChannelMembership.userId` has no relation to `User` (P9.1), so the bulk
    // of the channel is synthetic rows — the same fixture shape as
    // `scripts/seed-load-channels.ts`. The author and the five mentionable
    // people are members of BOTH channels, so a size comparison changes only
    // the number of bystanders.
    const synthetic = Math.max(members - 1 - MENTIONABLE.length, 0);
    const userIds = [
        AUTHOR,
        ...MENTIONABLE,
        ...Array.from({ length: synthetic }, (_, i) => `u-p910fan-bulk-${members}-${i}-${RUN}`),
    ];
    await db.channelMembership.createMany({
        data: userIds.map((userId) => ({ channelId: c.id, userId })),
    });
    await db.channel.update({ where: { id: c.id }, data: { memberCount: userIds.length } });
    return c.id;
}

describeFn('P9.10 — a post costs the same in a 2,000-member channel as in a 5-member one', () => {
    beforeAll(async () => {
        await db.$connect();
        small = await makeChannel(SMALL_MEMBERS);
        large = await makeChannel(LARGE_MEMBERS);

        // Warm every per-process cache on BOTH channels' path (DEK, flag
        // table, prepared metadata) so the first measured call is not paying
        // a one-off that the second does not — which would read as a size
        // effect.
        await postToChannel(ctxFor(AUTHOR), small, { body: 'загрявка', mentionUserIds: [MENTIONABLE[0]] });
        await postToChannel(ctxFor(AUTHOR), large, { body: 'загрявка', mentionUserIds: [MENTIONABLE[0]] });
        await readChannelFeed(ctxFor(AUTHOR), small);
        await readChannelFeed(ctxFor(AUTHOR), large);
    }, 120_000);

    afterAll(async () => {
        // Cascades from Channel take the posts, mentions and memberships.
        await db.channel.deleteMany({ where: { id: { in: [small, large].filter(Boolean) } } });
        await db.$disconnect();
    });

    it('the fixture is the size the criterion names — the control for every comparison', async () => {
        expect(await db.channelMembership.count({ where: { channelId: large } })).toBe(LARGE_MEMBERS);
        expect(await db.channelMembership.count({ where: { channelId: small } })).toBe(SMALL_MEMBERS + 1);
    });

    it('the INSTRUMENT sees the app client, and sees a per-member loop', async () => {
        // A real usecase call is non-zero — the spy is attached to the driver
        // the app's adapter actually uses.
        const real = await countStatements(() => readChannelFeed(ctxFor(AUTHOR), small));
        expect(real.n).toBeGreaterThan(0);

        // And the defect this file exists to catch is visible to it: N reads
        // in a loop move the count by at least N. Without this, a count that
        // stayed flat could mean "flat" or "blind".
        const N = 7;
        const looped = await countStatements(async () => {
            for (const userId of MENTIONABLE.concat(AUTHOR, AUTHOR)) {
                await appPrisma.channelMembership.findFirst({ where: { channelId: large, userId } });
            }
        });
        expect(looped.n).toBeGreaterThanOrEqual(N);
    });

    it('an ORDINARY post: no publish, no push, and the same statements at 2,000 members as at 5', async () => {
        const s = await measure(() => postToChannel(ctxFor(AUTHOR), small, { body: 'обикновена' }));
        const l = await measure(() => postToChannel(ctxFor(AUTHOR), large, { body: 'обикновена' }));

        console.log(`[p9-10-fanout] ordinary post: ${s.statements} statement(s) at ${SMALL_MEMBERS + 1} members, ${l.statements} at ${LARGE_MEMBERS}`);

        expect(l.publishes).toBe(0);
        expect(l.enqueues).toBe(0);
        expect(s.publishes).toBe(0);
        expect(l.statements).toBe(s.statements);
    });

    it('five mentions: exactly five publishes and five pushes, still independent of channel size', async () => {
        const s = await measure(() =>
            postToChannel(ctxFor(AUTHOR), small, { body: 'питане', mentionUserIds: MENTIONABLE }));
        const l = await measure(() =>
            postToChannel(ctxFor(AUTHOR), large, { body: 'питане', mentionUserIds: MENTIONABLE }));

        console.log(`[p9-10-fanout] 5-mention post: ${s.statements} statement(s) at ${SMALL_MEMBERS + 1} members, ${l.statements} at ${LARGE_MEMBERS}; ${l.activityPublishes} publish(es), ${l.enqueues} push job(s)`);

        // One per ADDRESSED person — the positive that makes the zeros above
        // mean "nothing to say" rather than "the publisher is broken".
        expect(l.activityPublishes).toBe(MENTIONABLE.length);
        expect(l.publishes).toBe(MENTIONABLE.length);
        expect(l.enqueues).toBe(MENTIONABLE.length);
        expect(l.statements).toBe(s.statements);
    });

    it('the mention push is BATCHED: a fifth mention costs a job, not a query', async () => {
        const one = await measure(() =>
            postToChannel(ctxFor(AUTHOR), large, { body: 'един', mentionUserIds: MENTIONABLE.slice(0, 1) }));
        const five = await measure(() =>
            postToChannel(ctxFor(AUTHOR), large, { body: 'петима', mentionUserIds: MENTIONABLE }));

        console.log(`[p9-10-fanout] mentions 1 vs 5 at ${LARGE_MEMBERS} members: ${one.statements} vs ${five.statements} statement(s), ${one.enqueues} vs ${five.enqueues} job(s)`);

        expect(one.enqueues).toBe(1);
        expect(five.enqueues).toBe(5);
        // The reads that resolve, filter and localise the recipients are each
        // one `in:` query, so the count is flat in k. A per-recipient
        // `findUnique` for `uiLanguage` — the N+1 the push half's docblock
        // names — adds four here.
        expect(five.statements).toBe(one.statements);
    });

    it('the FEED read the k6 scenario measures costs the same at 2,000 members as at 5', async () => {
        const s = await countStatements(() => readChannelFeed(ctxFor(AUTHOR), small));
        const l = await countStatements(() => readChannelFeed(ctxFor(AUTHOR), large));
        console.log(`[p9-10-fanout] feed read: ${s.n} statement(s) at ${SMALL_MEMBERS + 1} members, ${l.n} at ${LARGE_MEMBERS}`);
        expect(l.n).toBe(s.n);
    });
});
