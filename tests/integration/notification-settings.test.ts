/**
 * #3860 — switching web push on for every farm, and choosing how each farm
 * tells you.
 *
 * Every choice and every browser is stored through the real route, and every
 * outcome is read as the endpoints a real job reached. The two mocks are the
 * network hop and the queue: there is no Redis here, so what a job would have
 * enqueued is recorded, and run by hand where the next job is the point.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const reached: string[] = [];
/** What each push is filed under: the same tag replaces on the screen. */
const tags: string[] = [];
jest.mock('@/lib/security/safe-fetch', () => ({
    ...jest.requireActual('@/lib/security/safe-fetch'),
    fetchPublicUrl: async (url: string) => {
        reached.push(url);
        return new Response(null, { status: 201 });
    },
}));
jest.mock('node:dns/promises', () => ({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));
jest.mock('web-push', () => ({
    __esModule: true,
    setVapidDetails: () => undefined,
    generateRequestDetails: (sub: { endpoint: string }, payload: string) => {
        tags.push((JSON.parse(payload) as { tag: string }).tag);
        return { method: 'POST', headers: {}, body: Buffer.from(payload), endpoint: sub.endpoint };
    },
}));
jest.mock('@/env', () => {
    const { env } = jest.requireActual('@/env') as { env: Record<string, unknown> };
    const vapid: Record<string, string> = { VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv' };
    // `env` is a Proxy with no own keys, so it is wrapped rather than spread.
    return { env: new Proxy(env, { get: (t, k) => vapid[k as string] ?? Reflect.get(t, k) }) };
});
const enqueued: { name: string; payload: Record<string, unknown> }[] = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    ...(jest.requireActual('@/app-layer/jobs/queue') as object),
    enqueue: async (name: string, payload: Record<string, unknown>) => void enqueued.push({ name, payload }),
}));
let caller: { userId: string; userSessionId?: string; mfaPendingTenantIds?: string[] };
jest.mock('@/app-layer/context', () => ({
    ...(jest.requireActual('@/app-layer/context') as object),
    getUserCtx: async () => ({ requestId: 'r', email: 'me@example.test', ...caller }),
}));

import { DB_AVAILABLE } from './db-helper';
import { DELETE as deviceOff, POST as deviceSync, PUT as deviceOn } from '@/app/api/account/push-device/route';
import { GET as readPreferences, PUT as writePreference } from '@/app/api/account/notification-preferences/route';
import { runChannelDigest } from '@/app-layer/jobs/channel-digest';
import { runPersonPushSend, type PersonPushSendInput } from '@/app-layer/jobs/person-push-send';
import { runPushSend } from '@/app-layer/jobs/push-send';
import { runPushSummary } from '@/app-layer/jobs/push-summary';
import { listOwnNotificationPreferences } from '@/app-layer/usecases/notification-preference';
import { quietNightKey } from '@/lib/notifications/quiet-hours';
import { revokeOwnSession } from '@/lib/security/session-tracker';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `notif-${randomUUID().slice(0, 8)}`;
const [A, B, THEIRS] = [`${TAG}-a`, `${TAG}-b`, `${TAG}-x`];

const NOON = new Date('2026-11-16T10:00:00Z'); // 12:00 Sofia
const NIGHT = new Date('2026-11-16T21:00:00Z'); // 23:00 Sofia
const SIX = new Date('2026-11-17T04:00:30Z'); // 06:00 Sofia, the window just closed
const DIGEST_TIME = new Date('2026-11-17T05:20:00Z'); // 07:20 Sofia

/** Only `Date`: a faked timer hangs Prisma. */
const at = (now: Date) =>
    jest.useFakeTimers({
        doNotFake: [
            'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
            'nextTick', 'queueMicrotask', 'performance', 'hrtime', 'requestAnimationFrame',
            'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
        ],
        now,
    });

const browser = () => `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;

async function call(
    handler: (req: NextRequest, ctx: never) => Promise<Response>,
    method: string,
    path: string,
    body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
    const req = new NextRequest(`http://localhost${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const res = await handler(req, {} as never);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const DEVICE = '/api/account/push-device';
const PREFS = '/api/account/notification-preferences';
const keys = { p256dh: 'k', auth: 'a' };
const on = (endpoint: string, farmId?: string) => call(deviceOn as never, 'PUT', DEVICE, { endpoint, keys, farmId });
const off = (endpoint: string, farmId?: string) => call(deviceOff as never, 'DELETE', DEVICE, { endpoint, farmId });
const choose = (farmId: string, delivery: string) => call(writePreference as never, 'PUT', PREFS, { farmId, delivery });
const preferences = async () =>
    ((await call(readPreferences as never, 'GET', PREFS)).body.farms as { farmId: string; delivery: string }[]).map(
        (f) => [f.farmId, f.delivery],
    );

describeFn('notification settings (#3860)', () => {
    let me = '';
    let other = '';

    async function sent(run: () => Promise<unknown>): Promise<string[]> {
        reached.length = 0;
        await run();
        return [...reached].sort();
    }
    /** A farm notification: a task, a field alert. */
    const farmPush = (tenantId: string, userId = me) =>
        sent(() => runPushSend({ tenantId, recipientUserId: userId, title: 'т', body: 'б', link: null, collapseKey: 'k' }));
    /** A message or a mention, which has no farm. */
    const personPush = (extra: Partial<PersonPushSendInput> = {}, userId = me) =>
        sent(() =>
            runPersonPushSend({
                recipientUserId: userId, title: 'т', body: 'б', farmRelativePath: null, collapseKey: 'k', ...extra,
            }),
        );
    const signIn = async (userId: string) =>
        (
            await prisma.userSession.create({
                data: { sessionId: randomUUID(), userId, tenantId: A, expiresAt: new Date('2027-06-01T00:00:00Z') },
                select: { sessionId: true },
            })
        ).sessionId;

    beforeAll(async () => {
        for (const id of [A, B, THEIRS]) await prisma.tenant.create({ data: { id, name: id, slug: id } });
        [me, other] = await Promise.all(
            ['me', 'other'].map(async (n) =>
                (await prisma.user.create({ data: { email: `${TAG}-${n}@example.test` }, select: { id: true } })).id,
            ),
        );
        for (const [userId, tenantId] of [[me, A], [me, B], [other, A], [other, THEIRS]]) {
            // The operator persona cannot reach a farm's own push route.
            await prisma.tenantMembership.create({
                data: { userId, tenantId, role: 'MECHANISATOR', status: 'ACTIVE' },
            });
        }
    }, 60_000);

    beforeEach(() => {
        caller = { userId: me };
        enqueued.length = 0;
        at(NOON);
    });

    afterEach(async () => {
        jest.useRealTimers();
        const mine = { userId: { in: [me, other] } };
        await prisma.pushSubscription.deleteMany({ where: mine });
        await prisma.userNotificationPreference.deleteMany({ where: mine });
        await prisma.userSession.deleteMany({ where: mine });
        await prisma.notification.deleteMany({ where: mine });
        await prisma.tenantMembership.updateMany({ where: { userId: me }, data: { status: 'ACTIVE' } });
        await prisma.user.updateMany({ where: { id: me }, data: { channelDigestSentOn: null } });
    });

    describe('the browser switch', () => {
        it('on for every farm: each farm reaches it, and a message arrives ONCE', async () => {
            const mine = browser();
            const res = await on(mine);
            expect(res).toEqual({ status: 200, body: { farms: expect.arrayContaining([A, B]) } });
            expect(res.body.farms).toHaveLength(2);

            expect(await farmPush(A)).toEqual([mine]);
            expect(await farmPush(B)).toEqual([mine]);
            expect(await personPush()).toEqual([mine]);

            // Again is the same state, not a second set of rows.
            await on(mine);
            expect(await personPush()).toEqual([mine]);
        });

        it('one farm’s switch and the switch for all of them read the same rows', async () => {
            const mine = browser();
            await on(mine);
            expect((await off(mine, A)).body).toEqual({ farms: [B] });
            expect((await call(deviceSync as never, 'POST', DEVICE, { endpoint: mine })).body).toEqual({ farms: [B] });
            expect(await farmPush(A)).toEqual([]);
            expect(await farmPush(B)).toEqual([mine]);

            await on(mine, A);
            expect(await farmPush(A)).toEqual([mine]);
        });

        it('off for all leaves nothing behind, a farm the person has left included', async () => {
            const [mine, second] = [browser(), browser()];
            await on(mine);
            await on(second);
            await prisma.tenantMembership.updateMany({ where: { userId: me, tenantId: B }, data: { status: 'REMOVED' } });

            expect((await off(mine)).body).toEqual({ farms: [] });
            expect(await personPush()).toEqual([second]);
        });

        it('signing out stops it in every farm', async () => {
            const mine = browser();
            const session = await signIn(me);
            caller = { userId: me, userSessionId: session };
            await on(mine);
            expect(await personPush()).toEqual([mine]);

            await revokeOwnSession({ userId: me, sessionId: session, reason: 'user:self' });
            expect(await personPush()).toEqual([]);
            expect(await farmPush(B)).toEqual([]);
            expect(await prisma.pushSubscription.count({ where: { endpoint: mine } })).toBe(0);
        });

        it('takes the browser over from whoever had it, and never touches another person’s own', async () => {
            const [shared, theirs] = [browser(), browser()];
            caller = { userId: other };
            await on(shared);
            await on(theirs);
            caller = { userId: me };
            await on(shared);
            await off(theirs);
            expect(await personPush()).toEqual([shared]);
            expect(await personPush({}, other)).toEqual([theirs]);
        });

        it('refuses a farm that is not the caller’s, and one whose second factor is owed', async () => {
            const mine = browser();
            expect(await on(mine, THEIRS)).toMatchObject({ status: 404, body: { error: { code: 'TENANT_NOT_FOUND' } } });
            caller = { userId: me, mfaPendingTenantIds: [A] };
            expect(await on(mine, A)).toMatchObject({ status: 403, body: { error: { code: 'MFA_REQUIRED' } } });
            expect((await on(mine)).body).toEqual({ farms: [B] });
        });

        it('a browser is not crowded out by another one registered in many farms', async () => {
            const ids = Array.from({ length: 26 }, (_, i) => `${TAG}-many-${i}`);
            await prisma.tenant.createMany({ data: ids.map((id) => ({ id, name: id, slug: id })) });
            const [many, one] = [browser(), browser()];
            await prisma.pushSubscription.createMany({
                data: ids.map((tenantId) => ({ tenantId, userId: me, endpoint: many, ...keys })),
            });
            await on(one, A);
            expect(await personPush()).toEqual([many, one].sort());
        });
    });

    describe('the choice per farm', () => {
        let mine = '';
        beforeEach(async () => {
            mine = browser();
            await on(mine);
        });

        it('is immediate for every farm until somebody chooses, and reading stores nothing', async () => {
            expect(await preferences()).toEqual(expect.arrayContaining([[A, 'IMMEDIATE'], [B, 'IMMEDIATE']]));
            expect(await prisma.userNotificationPreference.count({ where: { userId: me } })).toBe(0);
            expect(await farmPush(A)).toEqual([mine]);
            expect(await personPush()).toEqual([mine]);
        });

        it('stores the caller’s own choice for that farm, and nobody else’s', async () => {
            expect(await choose(A, 'DISABLED')).toMatchObject({ status: 200, body: { farmId: A, delivery: 'DISABLED' } });
            expect(await preferences()).toEqual(expect.arrayContaining([[A, 'DISABLED'], [B, 'IMMEDIATE']]));
            // A colleague in the same farm keeps their own.
            expect((await listOwnNotificationPreferences(other)).map((f) => [f.farmId, f.delivery])).toEqual(
                expect.arrayContaining([[A, 'IMMEDIATE'], [THEIRS, 'IMMEDIATE']]),
            );
            expect(await prisma.userNotificationPreference.findMany({
                where: { tenantId: { in: [A, B, THEIRS] } }, select: { userId: true, tenantId: true },
            })).toEqual([{ userId: me, tenantId: A }]);
        });

        it('refuses a farm that is not the caller’s, a former farm, and a value that is not a choice', async () => {
            const notFound = { status: 404, body: { error: { code: 'TENANT_NOT_FOUND' } } };
            expect(await choose(THEIRS, 'DISABLED')).toMatchObject(notFound);
            expect(await choose('no-such-farm', 'DISABLED')).toMatchObject(notFound);
            await prisma.tenantMembership.updateMany({ where: { userId: me, tenantId: B }, data: { status: 'DEACTIVATED' } });
            expect(await choose(B, 'DISABLED')).toMatchObject(notFound);
            for (const bad of ['OFF', '', 'disabled']) {
                expect(await choose(A, bad)).toMatchObject({
                    status: 400, body: { error: { code: 'INVALID_NOTIFICATION_PREFERENCE' } },
                });
            }
            expect(await prisma.userNotificationPreference.count({ where: { tenantId: { in: [A, B, THEIRS] } } })).toBe(0);
        });

        it.each(['DAILY_DIGEST', 'DISABLED'])('%s stops that farm’s pushes and not the other farm’s', async (choice) => {
            await choose(A, choice);
            expect(await farmPush(A)).toEqual([]);
            expect(await farmPush(B)).toEqual([mine]);
            await choose(A, 'IMMEDIATE');
            expect(await farmPush(A)).toEqual([mine]);
        });

        it.each(['DAILY_DIGEST', 'DISABLED'])('%s in ONE farm stops messages and mentions too', async (choice) => {
            await choose(A, choice);
            expect(await personPush()).toEqual([]);
            await choose(A, 'IMMEDIATE');
            expect(await personPush()).toEqual([mine]);
        });

        it('a choice left behind in a former farm no longer counts', async () => {
            await choose(B, 'DISABLED');
            expect(await personPush()).toEqual([]);
            await prisma.tenantMembership.updateMany({ where: { userId: me, tenantId: B }, data: { status: 'REMOVED' } });
            expect(await personPush()).toEqual([mine]);
        });

        it('at night, only «immediately» is held for 06:00, and the summary asks again', async () => {
            at(NIGHT);
            const nightKey = quietNightKey(NIGHT)!;
            await prisma.notification.create({
                data: { tenantId: A, userId: me, type: 'TASK_ASSIGNED', title: 'т', message: 'с', createdAt: NIGHT },
            });
            for (const [choice, held] of [['DAILY_DIGEST', 0], ['DISABLED', 0], ['IMMEDIATE', 1]] as const) {
                enqueued.length = 0;
                await choose(A, choice);
                expect(await farmPush(A)).toEqual([]);
                expect([choice, enqueued.filter((e) => e.name === 'push-summary').length]).toEqual([choice, held]);
            }

            at(SIX);
            const summary = () => sent(() => runPushSummary({ tenantId: A, recipientUserId: me, nightKey }));
            expect(await summary()).toEqual([mine]);
            // Chosen during the night, after the push was held.
            for (const choice of ['DAILY_DIGEST', 'DISABLED']) {
                await choose(A, choice);
                expect([choice, await summary()]).toEqual([choice, []]);
            }
        });
    });

    describe('the night, at 06:00', () => {
        it('two farms are two notifications, neither replacing the other', async () => {
            const mine = browser();
            await on(mine);
            const nightKey = quietNightKey(NIGHT)!;
            await prisma.notification.createMany({
                data: [A, B].map((tenantId) => ({
                    tenantId, userId: me, type: 'TASK_ASSIGNED' as const, title: 'т', message: 'с', createdAt: NIGHT,
                })),
            });
            at(SIX);
            tags.length = 0;
            const run = (tenantId: string) => runPushSummary({ tenantId, recipientUserId: me, nightKey });
            expect(await sent(async () => void (await run(A), await run(B)))).toEqual([mine, mine]);
            expect(new Set(tags).size).toBe(2);
            // The same farm again still replaces its own.
            await run(A);
            expect(new Set(tags).size).toBe(2);
        });

        // The settings text promises this split.
        it('a task and a message are held for two separate summaries', async () => {
            await on(browser());
            at(NIGHT);
            expect(await farmPush(A)).toEqual([]);
            expect(await personPush()).toEqual([]);
            expect(enqueued.map((e) => e.name).sort()).toEqual(['person-push-summary', 'push-summary']);
        });
    });

    describe('the morning digest', () => {
        const channel = `${TAG}-channel`;
        let mine = '';

        beforeAll(async () => {
            await prisma.channel.create({
                data: { id: channel, key: `crop:${TAG}`, kind: 'CROP', nameBg: 'Пшеница', nameEn: 'Wheat' },
            });
            const post = await prisma.channelPost.create({
                data: { channelId: channel, authorUserId: other, kind: 'POST', body: 'п', createdAt: NIGHT },
            });
            await prisma.channelPostMention.create({ data: { postId: post.id, userId: me } });
            // A channel notice is not sent while channels are switched off.
            await prisma.featureFlag.upsert({
                where: { key: 'social.channels' },
                create: { key: 'social.channels', enabled: true },
                update: { enabled: true, cohorts: [] },
            });
        });
        afterAll(() => prisma.featureFlag.deleteMany({ where: { key: 'social.channels' } }));
        beforeEach(async () => {
            mine = browser();
            await on(mine);
            at(DIGEST_TIME);
        });

        /** Run the job, then the pushes it queued for this person. */
        async function digest(): Promise<string[]> {
            enqueued.length = 0;
            await runChannelDigest();
            const queued = enqueued.filter((e) => e.name === 'person-push-send' && e.payload.recipientUserId === me);
            return sent(async () => {
                for (const e of queued) await runPersonPushSend(e.payload as unknown as PersonPushSendInput);
            });
        }

        it('ARRIVES for «once a day», and for nobody who chose otherwise', async () => {
            expect(await digest()).toEqual([]);
            await choose(A, 'DAILY_DIGEST');
            expect(await digest()).toEqual([mine]);
            // While a single message still does not.
            expect(await personPush()).toEqual([]);

            await prisma.user.update({ where: { id: me }, data: { channelDigestSentOn: null } });
            await choose(B, 'DISABLED');
            expect(await digest()).toEqual([]);
        });

        it('stops with the farm it was chosen for', async () => {
            await choose(B, 'DAILY_DIGEST');
            await prisma.tenantMembership.updateMany({ where: { userId: me, tenantId: B }, data: { status: 'REMOVED' } });
            expect(await digest()).toEqual([]);
        });
    });
});
