/**
 * One push per person per channel per 30 s (owner ruling 2026-12-21) — the
 * WIRING, executed through `postToChannel` / `replyToPost` and the two jobs
 * against a real database.
 *
 * `tests/unit/channel-push-throttle.test.ts` executes the Redis half. This
 * asserts:
 *
 *   - the claim sits on the push path and NOT on the SSE path;
 *   - a held event is HELD, not dropped: one trailing push per window, which
 *     re-checks mute, ban, block and visibility at send time;
 *   - at night every event still writes its own `PersonPushDeferral` row, so
 *     the 06:00 summary counts all of them, and the trailing push adds none;
 *   - a push that fails to enqueue gives its window back.
 *
 * The throttle runs against `ioredis-mock`, injected by wrapping the real
 * functions. `@/lib/redis` is deliberately NOT mocked: the notification bus
 * reads it too, and a Redis there would move the bus out of process and make
 * every SSE count below asynchronous.
 */
import RedisMock from 'ioredis-mock';

const enqueueMock = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: (...a: unknown[]) => enqueueMock(...a),
}));

const mockThrottleRedis = new RedisMock();
jest.mock('@/lib/channels/push-throttle', () => {
    const actual = jest.requireActual('@/lib/channels/push-throttle');
    return {
        ...actual,
        claimChannelPushSlot: (u: string, c: string) =>
            actual.claimChannelPushSlot(u, c, mockThrottleRedis),
        releaseChannelPushSlot: (u: string, c: string, w: string) =>
            actual.releaseChannelPushSlot(u, c, w, mockThrottleRedis),
        noteHeldChannelPush: (u: string, c: string, w: string, p: string) =>
            actual.noteHeldChannelPush(u, c, w, p, mockThrottleRedis),
        takeHeldChannelPushes: (u: string, c: string, w: string) =>
            actual.takeHeldChannelPushes(u, c, w, mockThrottleRedis),
    };
});

const sentWeb = jest.fn().mockResolvedValue({ sent: 1, retryable: 0 });
jest.mock('@/lib/notifications/web-push', () => ({
    ...(jest.requireActual('@/lib/notifications/web-push') as object),
    sendWebPushToPerson: (...a: unknown[]) => sentWeb(...a),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { runChannelPushTrailing } from '@/app-layer/jobs/channel-push-trailing';
import { runPersonPushSend } from '@/app-layer/jobs/person-push-send';
import type { ChannelPushTrailingPayload, PersonPushSendPayload } from '@/app-layer/jobs/types';
import { joinChannel, postToChannel, replyToPost } from '@/app-layer/usecases/channels';
import {
    subscribeToChannelActivity,
    getNotificationBusMode,
    __resetNotificationBusForTests,
    type NotificationEvent,
} from '@/lib/notifications/notification-bus';
import { hashForLookup } from '@/lib/security/encryption';
import type { UserContext } from '@/app-layer/types';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const AUTHOR = `u-throttle-author-${randomUUID()}`;
const SECOND_AUTHOR = `u-throttle-author2-${randomUUID()}`;
const READER = `u-throttle-reader-${randomUUID()}`;
const OTHER_READER = `u-throttle-other-${randomUUID()}`;
/** A real User with a farm and a device, so a delivery decision can say yes. */
const DEVICE_READER = `u-throttle-device-${randomUUID()}`;
const FARM = `t-throttle-${randomUUID()}`;
let channelA = '';
let channelB = '';

// 2026-11-14 is EET (UTC+2): 21:00Z is 23:00 Sofia, 10:00Z is 12:00 Sofia.
const NIGHT = new Date('2026-11-14T21:00:00Z');
const DAY = new Date('2026-11-14T10:00:00Z');

function fakeNow(at: Date): void {
    // Only the clock: Prisma's internals use timers, and faking them hangs it.
    jest.useFakeTimers({
        doNotFake: [
            'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
            'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask',
            'performance', 'hrtime', 'requestAnimationFrame',
            'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
        ],
        now: at,
    });
}

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

function listen(userId: string): { got: NotificationEvent[]; stop: () => void } {
    const got: NotificationEvent[] = [];
    const stop = subscribeToChannelActivity({ userId, send: (e) => got.push(e) });
    return { got, stop };
}

const sendsFor = (userId: string) =>
    enqueueMock.mock.calls
        .filter((c) => c[0] === 'person-push-send')
        .map((c) => c[1] as PersonPushSendPayload)
        .filter((p) => p.recipientUserId === userId);

/** Sends that will interrupt somebody — the throttle's own unit. */
const pushesFor = (userId: string) => sendsFor(userId).filter((p) => !p.throttled);

const trailingFor = (userId: string) =>
    enqueueMock.mock.calls
        .filter((c) => c[0] === 'channel-push-trailing')
        .filter((c) => (c[1] as ChannelPushTrailingPayload).recipientUserId === userId)
        .map((c) => ({
            payload: c[1] as ChannelPushTrailingPayload,
            options: c[2] as { jobId: string; delay: number },
        }));

describeFn('channel pushes: at most one per person per channel per 30 s', () => {
    beforeAll(async () => {
        await prisma.$connect();
        const mk = async (tag: string) =>
            (await prisma.channel.create({
                data: { key: `crop:throttle-${tag}-${randomUUID()}`, nameBg: 'Тест', nameEn: 'T', kind: 'CROP' },
                select: { id: true },
            })).id;
        channelA = await mk('a');
        channelB = await mk('b');

        await prisma.tenant.create({ data: { id: FARM, slug: `thr-${randomUUID()}`.slice(0, 40), name: 'ЗК Тест' } });
        const email = `${DEVICE_READER}@example.test`;
        await prisma.user.create({
            data: { id: DEVICE_READER, email, emailHash: hashForLookup(email), uiLanguage: 'bg' },
        });
        await prisma.tenantMembership.create({
            data: { tenantId: FARM, userId: DEVICE_READER, role: 'EDITOR', status: 'ACTIVE' },
        });
        await prisma.pushSubscription.create({
            data: {
                tenantId: FARM, userId: DEVICE_READER, platform: 'WEB',
                endpoint: `https://push.example.test/${randomUUID()}`, p256dh: 'k', auth: 'a',
            },
        });

        for (const ch of [channelA, channelB]) {
            for (const u of [AUTHOR, SECOND_AUTHOR, READER, OTHER_READER, DEVICE_READER]) {
                await joinChannel(ctxFor(u), ch);
            }
        }
    }, 120_000);

    afterAll(async () => {
        jest.useRealTimers();
        await prisma.personPushDeferral.deleteMany({ where: { recipientUserId: DEVICE_READER } });
        await prisma.userBlock.deleteMany({ where: { blockerUserId: DEVICE_READER } });
        await prisma.channel.deleteMany({ where: { id: { in: [channelA, channelB] } } });
        await prisma.pushSubscription.deleteMany({ where: { userId: DEVICE_READER } });
        await prisma.tenantMembership.deleteMany({ where: { userId: DEVICE_READER } });
        await prisma.user.deleteMany({ where: { id: DEVICE_READER } });
        await prisma.tenant.deleteMany({ where: { id: FARM } });
        await prisma.$disconnect();
    });

    beforeEach(async () => {
        jest.useRealTimers();
        __resetNotificationBusForTests();
        enqueueMock.mockReset();
        enqueueMock.mockResolvedValue(undefined);
        sentWeb.mockClear();
        await mockThrottleRedis.flushall();
        await prisma.personPushDeferral.deleteMany({ where: { recipientUserId: DEVICE_READER } });
        await prisma.userBlock.deleteMany({ where: { blockerUserId: DEVICE_READER } });
        await prisma.channelMembership.updateMany({
            where: { userId: DEVICE_READER },
            data: { mutedAt: null },
        });
    });

    it('the bus is in-process, so the SSE counts below are synchronous', () => {
        expect(getNotificationBusMode()).toBe('in-process');
    });

    it('a second mention in the window still reaches an open app, but pushes once', async () => {
        const them = listen(READER);
        try {
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [READER] });
            await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [READER] });
        } finally {
            them.stop();
        }
        // The SSE half is never throttled…
        expect(them.got).toHaveLength(2);
        // …the interruption is.
        expect(pushesFor(READER)).toHaveLength(1);
    }, 60_000);

    it('a mention and then a reply in the same channel are ONE interruption, and the reply is HELD', async () => {
        const parent = await postToChannel(ctxFor(READER), channelA, { body: 'Въпрос' });
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Спомен', mentionUserIds: [READER] });
        await replyToPost(ctxFor(SECOND_AUTHOR), parent.postId, { body: 'Отговор' });
        await replyToPost(ctxFor(AUTHOR), parent.postId, { body: 'Още' });
        expect(pushesFor(READER)).toHaveLength(1);
        // Both held events still go to the send job, marked throttled…
        expect(sendsFor(READER).filter((p) => p.throttled)).toHaveLength(2);
        // …and ONE trailing push is scheduled for the window, deduplicated by
        // a jobId that is the same for both, after the window closes.
        const trailing = trailingFor(READER);
        expect(trailing).toHaveLength(2);
        expect(new Set(trailing.map((t) => t.options.jobId)).size).toBe(1);
        expect(trailing[0]!.options.delay).toBeGreaterThan(0);
        expect(trailing[0]!.options.delay).toBeLessThanOrEqual(30_500);
    }, 60_000);

    it('the window is per CHANNEL and per PERSON (the controls)', async () => {
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'А', mentionUserIds: [READER] });
        // Another channel inside the window: its own push.
        await postToChannel(ctxFor(AUTHOR), channelB, { body: 'Б', mentionUserIds: [READER] });
        // Another person in the same channel: their own push.
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'В', mentionUserIds: [OTHER_READER] });
        expect(pushesFor(READER)).toHaveLength(2);
        expect(pushesFor(OTHER_READER)).toHaveLength(1);
        expect(trailingFor(READER)).toHaveLength(0);
    }, 60_000);

    it('once the window has passed, the next mention pushes again', async () => {
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Едно', mentionUserIds: [READER] });
        await mockThrottleRedis.flushall(); // what the 30 s expiry does
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Две', mentionUserIds: [READER] });
        expect(pushesFor(READER)).toHaveLength(2);
    }, 60_000);

    it('a push that fails to enqueue gives its window back', async () => {
        enqueueMock.mockRejectedValueOnce(new Error('queue down'));
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Изгубено', mentionUserIds: [READER] });
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Следващо', mentionUserIds: [READER] });
        // The first attempt threw; the second is NOT hidden by its claim.
        expect(pushesFor(READER)).toHaveLength(2);
        expect(trailingFor(READER)).toHaveLength(0);
    }, 60_000);

    describe('the trailing push', () => {
        async function holdOne(): Promise<ChannelPushTrailingPayload> {
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [DEVICE_READER] });
            await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [DEVICE_READER] });
            const t = trailingFor(DEVICE_READER);
            expect(t).toHaveLength(1);
            // The window closes — what the TTL does before the job runs.
            await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
            return t[0]!.payload;
        }

        it('tells the person there is more, once, linking to «За Вас»', async () => {
            fakeNow(DAY);
            const payload = await holdOne();
            const r = await runChannelPushTrailing(payload);
            expect(r).toEqual({ held: 1, delivered: 1, outcome: 'sent' });
            expect(sentWeb).toHaveBeenCalledTimes(1);
            const push = sentWeb.mock.calls[0]![1] as { body: string; url: string };
            expect(push.body).toBe('Има още за Вас в Тест.');
            expect(push.url).toMatch(/^\/t\/[^/]+\/channels\/for-you$/);
            // A second run finds nothing to send twice.
            expect((await runChannelPushTrailing(payload)).outcome).toBe('nothing_held');
            expect(sentWeb).toHaveBeenCalledTimes(1);
        }, 60_000);

        it('stands down when the person muted the channel in the meantime', async () => {
            fakeNow(DAY);
            const payload = await holdOne();
            await prisma.channelMembership.updateMany({
                where: { userId: DEVICE_READER, channelId: channelA },
                data: { mutedAt: new Date() },
            });
            expect((await runChannelPushTrailing(payload)).outcome).toBe('not_reachable');
            expect(sentWeb).not.toHaveBeenCalled();
        }, 60_000);

        it('stands down when every held post is by somebody the person blocked', async () => {
            fakeNow(DAY);
            const payload = await holdOne();
            await prisma.userBlock.create({
                data: { blockerUserId: DEVICE_READER, blockedUserId: SECOND_AUTHOR },
            });
            expect((await runChannelPushTrailing(payload)).outcome).toBe('nothing_left');
            expect(sentWeb).not.toHaveBeenCalled();
        }, 60_000);

        it('stands down when a new event already opened the next window', async () => {
            fakeNow(DAY);
            const payload = await holdOne();
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Трето', mentionUserIds: [DEVICE_READER] });
            expect((await runChannelPushTrailing(payload)).outcome).toBe('superseded');
            expect(sentWeb).not.toHaveBeenCalled();
        }, 60_000);
    });

    it('at night, every event writes its own deferral row and the trailing push adds none', async () => {
        fakeNow(NIGHT);
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Нощ 1', mentionUserIds: [DEVICE_READER] });
        await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Нощ 2', mentionUserIds: [DEVICE_READER] });

        const sends = sendsFor(DEVICE_READER);
        expect(sends).toHaveLength(2);
        expect(sends.filter((p) => p.throttled)).toHaveLength(1);
        // Run the jobs the way the worker would.
        for (const p of sends) await runPersonPushSend(p);

        const rows = await prisma.personPushDeferral.findMany({
            where: { recipientUserId: DEVICE_READER },
            select: { postId: true },
        });
        expect(rows).toHaveLength(2);
        expect(new Set(rows.map((r) => r.postId)).size).toBe(2);

        await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
        const [trailing] = trailingFor(DEVICE_READER);
        await runChannelPushTrailing(trailing!.payload);
        expect(await prisma.personPushDeferral.count({ where: { recipientUserId: DEVICE_READER } })).toBe(2);
        expect(sentWeb).not.toHaveBeenCalled();
    }, 60_000);

    it('by day, a held event sends nothing from its own job (the control)', async () => {
        fakeNow(DAY);
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Ден 1', mentionUserIds: [DEVICE_READER] });
        await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Ден 2', mentionUserIds: [DEVICE_READER] });
        for (const p of sendsFor(DEVICE_READER)) await runPersonPushSend(p);
        // The first push went out; the held one did not.
        expect(sentWeb).toHaveBeenCalledTimes(1);
        expect(await prisma.personPushDeferral.count({ where: { recipientUserId: DEVICE_READER } })).toBe(0);
    }, 60_000);
});
