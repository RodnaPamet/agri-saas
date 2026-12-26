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
const mockClearFails = { next: false };
const mockReleaseLost = { next: false };
/** Runs before each note is written — a test advances the clock here. */
const mockBeforeNote: { fn: (() => void) | null } = { fn: null };
jest.mock('@/lib/channels/push-throttle', () => {
    const actual = jest.requireActual('@/lib/channels/push-throttle');
    return {
        ...actual,
        claimChannelPushSlot: (u: string, c: string, _client: unknown, opts?: object) =>
            actual.claimChannelPushSlot(u, c, mockThrottleRedis, opts),
        releaseChannelPushSlot: (u: string, c: string, w: string, _client: unknown, ms?: number) => {
            if (mockReleaseLost.next) {
                // The release timed out: the window stays open.
                mockReleaseLost.next = false;
                return Promise.resolve();
            }
            return actual.releaseChannelPushSlot(u, c, w, mockThrottleRedis, ms);
        },
        noteHeldChannelPushes: async (u: string, c: string, w: string, h: unknown) => {
            const ok = await actual.noteHeldChannelPushes(u, c, w, h, mockThrottleRedis);
            mockBeforeNote.fn?.();
            return ok;
        },
        markChannelPushSent: (u: string, c: string, w: string) =>
            actual.markChannelPushSent(u, c, w, mockThrottleRedis),
        wasChannelPushSent: (u: string, c: string, w: string) =>
            actual.wasChannelPushSent(u, c, w, mockThrottleRedis),
        noteHeldChannelPush: async (u: string, c: string, w: string, h: unknown) => {
            const ok = await actual.noteHeldChannelPush(u, c, w, h, mockThrottleRedis);
            mockBeforeNote.fn?.();
            return ok;
        },
        readHeldChannelPushes: (u: string, c: string, w: string) =>
            actual.readHeldChannelPushes(u, c, w, mockThrottleRedis),
        clearHeldChannelPushes: (u: string, c: string, w: string, read: unknown) => {
            if (mockClearFails.next) {
                mockClearFails.next = false;
                return Promise.reject(new Error('redis went away'));
            }
            return actual.clearHeldChannelPushes(u, c, w, read, mockThrottleRedis);
        },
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
import * as pushSendModule from '@/app-layer/jobs/person-push-send';
import { runPersonPushSend } from '@/app-layer/jobs/person-push-send';
import { runPersonPushSummary } from '@/app-layer/jobs/person-push-summary';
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

        // Every job asks the flag again at send time (#3793).
        await prisma.featureFlag.upsert({
            where: { key: 'social.channels' },
            create: { key: 'social.channels', enabled: true },
            update: { enabled: true, cohorts: [] },
        });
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
        await prisma.featureFlag.deleteMany({ where: { key: 'social.channels' } });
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
        mockClearFails.next = false;
        mockReleaseLost.next = false;
        mockBeforeNote.fn = null;
        await mockThrottleRedis.flushall();
        await prisma.personPushDeferral.deleteMany({ where: { recipientUserId: DEVICE_READER } });
        await prisma.userBlock.deleteMany({ where: { blockerUserId: DEVICE_READER } });
        await prisma.channelMembership.updateMany({
            where: { userId: DEVICE_READER },
            data: { mutedAt: null, lastReadAt: null },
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

        it('a new event that opened the next window CARRIES the held post into it', async () => {
            fakeNow(DAY);
            const payload = await holdOne();
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Трето', mentionUserIds: [DEVICE_READER] });
            expect((await runChannelPushTrailing(payload)).outcome).toBe('carried_forward');
            // Nothing sent NOW — the open window's own trailing job will.
            expect(sentWeb).not.toHaveBeenCalled();
            const next = trailingFor(DEVICE_READER).filter((t) => t.payload.windowId !== payload.windowId);
            expect(next).toHaveLength(1);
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
    it('one recipient whose push cannot be enqueued costs nobody else theirs, and gets its window back', async () => {
        enqueueMock.mockRejectedValueOnce(new Error('queue down'));
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Двама', mentionUserIds: [READER, OTHER_READER] });
        const calls = enqueueMock.mock.calls.filter((c) => c[0] === 'person-push-send');
        // Both were attempted: the throw for the first did not end the loop.
        expect(calls).toHaveLength(2);
        const failedFor = (calls[0]![1] as PersonPushSendPayload).recipientUserId;
        const okFor = failedFor === READER ? OTHER_READER : READER;

        enqueueMock.mockClear();
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Пак', mentionUserIds: [READER, OTHER_READER] });
        // The failed recipient's window was released, so they are pushed now…
        expect(pushesFor(failedFor)).toHaveLength(1);
        // …while the one who WAS pushed is inside their window and held.
        expect(pushesFor(okFor)).toHaveLength(0);
        expect(trailingFor(okFor)).toHaveLength(1);
    }, 60_000);

    it('a held event whose trailing push cannot be scheduled is sent as an ordinary push', async () => {
        enqueueMock.mockImplementation(async (name: string) => {
            if (name === 'channel-push-trailing') throw new Error('queue down');
        });
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Едно', mentionUserIds: [READER] });
        await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Две', mentionUserIds: [READER] });
        expect(pushesFor(READER)).toHaveLength(2);
        expect(sendsFor(READER).filter((p) => p.throttled)).toHaveLength(0);
    }, 60_000);

    it('a window held before 22:00 that closes after it writes the rows the day sends did not', async () => {
        // 21:59:50 Sofia (EET, UTC+2).
        fakeNow(new Date('2026-11-14T19:59:50Z'));
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Преди', mentionUserIds: [DEVICE_READER] });
        await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Задържано', mentionUserIds: [DEVICE_READER] });
        for (const p of sendsFor(DEVICE_READER)) await runPersonPushSend(p);
        // By day: one push went out, the held one recorded nothing.
        expect(sentWeb).toHaveBeenCalledTimes(1);
        expect(await prisma.personPushDeferral.count({ where: { recipientUserId: DEVICE_READER } })).toBe(0);
        const held = sendsFor(DEVICE_READER).find((p) => p.throttled)!;

        // The window closes 30 s later, at 22:00:20 — inside quiet hours.
        fakeNow(new Date('2026-11-14T20:00:20Z'));
        const [trailing] = trailingFor(DEVICE_READER);
        await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
        enqueueMock.mockClear();
        const r = await runChannelPushTrailing(trailing!.payload);
        expect(r.outcome).toBe('held_for_quiet_hours');
        const rows = await prisma.personPushDeferral.findMany({
            where: { recipientUserId: DEVICE_READER },
            select: { postId: true, kind: true },
        });
        expect(rows).toEqual([{ postId: held.subject && 'postId' in held.subject ? held.subject.postId : null, kind: 'CHANNEL_MENTION' }]);
        // …and the 06:00 summary is scheduled for them.
        expect(enqueueMock.mock.calls.filter((c) => c[0] === 'person-push-summary')).toHaveLength(1);
        expect(sentWeb).toHaveBeenCalledTimes(1);
    }, 60_000);

    it('a held post the person has already read is not pushed about', async () => {
        fakeNow(DAY);
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [DEVICE_READER] });
        await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [DEVICE_READER] });
        await prisma.channelMembership.updateMany({
            where: { userId: DEVICE_READER, channelId: channelA },
            data: { lastReadAt: new Date(Date.now() + 1000) },
        });
        await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
        const [trailing] = trailingFor(DEVICE_READER);
        expect((await runChannelPushTrailing(trailing!.payload)).outcome).toBe('nothing_left');
        expect(sentWeb).not.toHaveBeenCalled();
    }, 60_000);

    it('a run that fails after sending is retried without sending twice', async () => {
        fakeNow(DAY);
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [DEVICE_READER] });
        await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [DEVICE_READER] });
        await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
        const [trailing] = trailingFor(DEVICE_READER);

        mockClearFails.next = true;
        await expect(runChannelPushTrailing(trailing!.payload)).rejects.toThrow('redis went away');
        expect(sentWeb).toHaveBeenCalledTimes(1);
        // The retry still finds the held post (it was read, not taken)…
        const retry = await runChannelPushTrailing(trailing!.payload);
        // …and stands down, because the first run's push holds the window —
        // its OWN window, recognised by the derived id, so nothing is carried.
        expect(retry.outcome).toBe('superseded');
        expect(sentWeb).toHaveBeenCalledTimes(1);
        expect(trailingFor(DEVICE_READER).filter((t) => t.payload.windowId !== trailing!.payload.windowId))
            .toHaveLength(0);
    }, 60_000);
    describe('the coordinator\'s five corrections (2026-12-22)', () => {
        // 05:59:50 and 06:00:20 Sofia (EET, UTC+2).
        const BEFORE_SIX = new Date('2026-11-15T03:59:50Z');
        const AFTER_SIX = new Date('2026-11-15T04:00:20Z');

        async function closeWindow(): Promise<ChannelPushTrailingPayload> {
            const t = trailingFor(DEVICE_READER);
            expect(t.length).toBeGreaterThan(0);
            await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
            return t[0]!.payload;
        }

        it('1. a held REPLY survives a later read cursor: the feed never shows replies', async () => {
            fakeNow(DAY);
            const parent = await postToChannel(ctxFor(DEVICE_READER), channelA, { body: 'Въпрос' });
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Спомен', mentionUserIds: [DEVICE_READER] });
            await replyToPost(ctxFor(SECOND_AUTHOR), parent.postId, { body: 'Отговор' });
            const payload = await closeWindow();
            // The person opened the channel after both: the cursor is past the reply.
            await prisma.channelMembership.updateMany({
                where: { userId: DEVICE_READER, channelId: channelA },
                data: { lastReadAt: new Date(Date.now() + 60_000) },
            });
            expect((await runChannelPushTrailing(payload)).outcome).toBe('sent');
            expect(sentWeb).toHaveBeenCalledTimes(1);
        }, 60_000);

        it('2. a send that throws gives the window back, and the retry sends', async () => {
            fakeNow(DAY);
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [DEVICE_READER] });
            await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [DEVICE_READER] });
            const payload = await closeWindow();
            const spy = jest.spyOn(pushSendModule, 'runPersonPushSend')
                .mockRejectedValueOnce(new Error('send blew up'));
            try {
                await expect(runChannelPushTrailing(payload)).rejects.toThrow('send blew up');
            } finally {
                spy.mockRestore();
            }
            expect(sentWeb).not.toHaveBeenCalled();
            expect((await runChannelPushTrailing(payload)).outcome).toBe('sent');
            expect(sentWeb).toHaveBeenCalledTimes(1);
        }, 60_000);

        it('3. at night the summary is enqueued even when every held post already has its row', async () => {
            fakeNow(NIGHT);
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [DEVICE_READER] });
            await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [DEVICE_READER] });
            const held = sendsFor(DEVICE_READER).find((p) => p.throttled)!;
            await runPersonPushSend(held);
            const payload = await closeWindow();
            const rowsBefore = await prisma.personPushDeferral.count({ where: { recipientUserId: DEVICE_READER } });
            enqueueMock.mockClear();
            expect((await runChannelPushTrailing(payload)).outcome).toBe('held_for_quiet_hours');
            expect(enqueueMock.mock.calls.filter((c) => c[0] === 'person-push-summary')).toHaveLength(1);
            // …and writes no second row for a post that has one.
            expect(await prisma.personPushDeferral.count({ where: { recipientUserId: DEVICE_READER } }))
                .toBe(rowsBefore);
        }, 60_000);

        it('4. a window straddling 06:00 does not add «Има още» about a post already in the summary', async () => {
            fakeNow(BEFORE_SIX);
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [DEVICE_READER] });
            await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [DEVICE_READER] });
            const held = sendsFor(DEVICE_READER).find((p) => p.throttled)!;
            await runPersonPushSend(held);
            expect(await prisma.personPushDeferral.count({ where: { recipientUserId: DEVICE_READER } })).toBe(1);
            fakeNow(AFTER_SIX);
            const payload = await closeWindow();
            expect((await runChannelPushTrailing(payload)).outcome).toBe('nothing_left');
            expect(sentWeb).not.toHaveBeenCalled();
        }, 60_000);

        it('5. the summary counts distinct posts, not rows', async () => {
            fakeNow(DAY);
            const post = await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Едно' });
            const nightKey = '2026-11-14';
            await prisma.personPushDeferral.createMany({
                data: [
                    // One post, two rows: its throttled send and the trailing job.
                    { recipientUserId: DEVICE_READER, nightKey, kind: 'CHANNEL_MENTION', channelId: channelA, postId: post.postId },
                    { recipientUserId: DEVICE_READER, nightKey, kind: 'CHANNEL_MENTION', channelId: channelA, postId: post.postId },
                ],
            });
            const r = await runPersonPushSummary({ recipientUserId: DEVICE_READER, nightKey });
            expect(r.count).toBe(1);
            // One item links to the item itself, not to the «За Вас» list.
            const [summaryPush] = sendsFor(DEVICE_READER);
            expect(summaryPush!.farmRelativePath).toContain(post.postId);
        }, 60_000);
    });

    describe('the coordinator\'s second screening (2026-12-22)', () => {
        it('1. a superseded window loses nothing: 0 s mention, 8 s reply held, 30.2 s mention → one later «Има още»', async () => {
            fakeNow(DAY);
            const parent = await postToChannel(ctxFor(DEVICE_READER), channelA, { body: 'Въпрос' });
            // 0 s: A mentions — sent, opens W1.
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'А', mentionUserIds: [DEVICE_READER] });
            // 8 s: B replies — held in W1.
            await replyToPost(ctxFor(SECOND_AUTHOR), parent.postId, { body: 'Б' });
            const [w1] = trailingFor(DEVICE_READER);
            expect(w1).toBeDefined();
            // 30 s: W1 closes. 30.2 s: C mentions — sent, opens W2.
            await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'В', mentionUserIds: [DEVICE_READER] });
            // 30.5 s: W1's trailing job loses the claim to W2.
            expect((await runChannelPushTrailing(w1!.payload)).outcome).toBe('carried_forward');
            expect(sentWeb).not.toHaveBeenCalled();
            // W2 closes; its trailing job announces B.
            const w2 = trailingFor(DEVICE_READER).filter((t) => t.payload.windowId !== w1!.payload.windowId);
            expect(w2).toHaveLength(1);
            await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
            expect((await runChannelPushTrailing(w2[0]!.payload)).outcome).toBe('sent');
            expect(sentWeb).toHaveBeenCalledTimes(1);
        }, 60_000);

        it('1b. a carry that cannot be noted THROWS, and the old set is kept for the retry', async () => {
            fakeNow(DAY);
            const payload = await (async () => {
                await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [DEVICE_READER] });
                await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [DEVICE_READER] });
                await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
                return trailingFor(DEVICE_READER)[0]!.payload;
            })();
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Трето', mentionUserIds: [DEVICE_READER] });
            enqueueMock.mockRejectedValueOnce(new Error('queue down'));
            await expect(runChannelPushTrailing(payload)).rejects.toThrow('queue down');
            const key = `channel-push-held:${DEVICE_READER}:${channelA}:${payload.windowId}`;
            expect(await mockThrottleRedis.scard(key)).toBe(1);
        }, 60_000);

        it('2. posting does not wait for each recipient\'s failing enqueue in turn', async () => {
            const DELAY = 1_000;
            enqueueMock.mockImplementation(
                () => new Promise((_, reject) => setTimeout(() => reject(new Error('redis down')), DELAY)),
            );
            const recipients = [READER, OTHER_READER, DEVICE_READER, SECOND_AUTHOR];
            const started = Date.now();
            await postToChannel(ctxFor(AUTHOR), channelB, { body: 'Бавно', mentionUserIds: recipients });
            const took = Date.now() - started;
            // One delay, not one per recipient.
            expect(took).toBeLessThan(DELAY * 2.5);
            expect(took).toBeGreaterThanOrEqual(DELAY - 50);
        }, 60_000);

        it('4. a note written after its window closed is not relied on: the event is SENT', async () => {
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [READER] });
            const realNow = Date.now;
            // The note lands 31 s later than the claim — past the window.
            mockBeforeNote.fn = () => {
                const shifted = realNow() + 31_000;
                jest.spyOn(Date, 'now').mockReturnValue(shifted);
            };
            try {
                await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [READER] });
            } finally {
                jest.restoreAllMocks();
            }
            expect(pushesFor(READER)).toHaveLength(2);
            expect(trailingFor(READER)).toHaveLength(0);
        }, 60_000);

        it('5. quiet hours beginning at the send makes the job retry into the night branch', async () => {
            fakeNow(DAY);
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Първо', mentionUserIds: [DEVICE_READER] });
            await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Второ', mentionUserIds: [DEVICE_READER] });
            await mockThrottleRedis.del(`channel-push:${DEVICE_READER}:${channelA}`);
            const [t] = trailingFor(DEVICE_READER);
            // The send itself sees 22:00 — what the real send answers then:
            const real = pushSendModule.runPersonPushSend;
            const spy = jest.spyOn(pushSendModule, 'runPersonPushSend').mockImplementationOnce(async (input) => {
                fakeNow(NIGHT);
                return real(input);
            });
            try {
                await expect(runChannelPushTrailing(t!.payload)).rejects.toThrow('quiet hours began');
            } finally {
                spy.mockRestore();
            }
            expect(sentWeb).not.toHaveBeenCalled();
            // The retry, now at night, records the post for the 06:00 summary.
            expect((await runChannelPushTrailing(t!.payload)).outcome).toBe('held_for_quiet_hours');
            expect(await prisma.personPushDeferral.count({ where: { recipientUserId: DEVICE_READER } })).toBe(1);
        }, 60_000);
    });

    describe('the coordinator\'s third screening (2026-12-22): a window id is not proof of a send', () => {
        const windowKey = () => `channel-push:${DEVICE_READER}:${channelA}`;

        async function holdTwo(): Promise<ChannelPushTrailingPayload> {
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'А', mentionUserIds: [DEVICE_READER] });
            await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Б', mentionUserIds: [DEVICE_READER] });
            const [w] = trailingFor(DEVICE_READER);
            await mockThrottleRedis.del(windowKey());
            return w!.payload;
        }

        it('(a) a send that fails after an event was held against its attempt window loses nothing', async () => {
            fakeNow(DAY);
            const w = await holdTwo();
            const spy = jest.spyOn(pushSendModule, 'runPersonPushSend').mockImplementationOnce(async () => {
                // While attempt 1 holds the window, C mentions the person: C is
                // held against attempt 1's window.
                await postToChannel(ctxFor(AUTHOR), channelA, { body: 'В', mentionUserIds: [DEVICE_READER] });
                throw new Error('send blew up');
            });
            try {
                await expect(runChannelPushTrailing(w)).rejects.toThrow('send blew up');
            } finally {
                spy.mockRestore();
            }
            // The retry opens a NEW attempt window and sends about B.
            expect((await runChannelPushTrailing(w)).outcome).toBe('sent');
            expect(sentWeb).toHaveBeenCalledTimes(1);
            // Attempt 1's window has its own job, about C. It runs while the
            // retry's window is open: C is carried there, not lost.
            const attempt1 = trailingFor(DEVICE_READER).filter((t) => t.payload.windowId.startsWith(`${w.windowId}.t.`));
            expect(attempt1).toHaveLength(1);
            expect((await runChannelPushTrailing(attempt1[0]!.payload)).outcome).toBe('carried_forward');
            const next = trailingFor(DEVICE_READER).filter((t) =>
                t.payload.windowId !== w.windowId && t.payload.windowId !== attempt1[0]!.payload.windowId);
            expect(next).toHaveLength(1);
            // The ids differ, so the carry's job is not deduplicated against a finished one.
            expect(next[0]!.options.jobId).not.toBe(attempt1[0]!.options.jobId);
            await mockThrottleRedis.del(windowKey());
            expect((await runChannelPushTrailing(next[0]!.payload)).outcome).toBe('sent');
            expect(sentWeb).toHaveBeenCalledTimes(2);
        }, 60_000);

        it('(b) a release that is lost after a failed send does not make the retry stand down', async () => {
            fakeNow(DAY);
            const w = await holdTwo();
            mockReleaseLost.next = true;
            const spy = jest.spyOn(pushSendModule, 'runPersonPushSend')
                .mockRejectedValueOnce(new Error('send blew up'));
            try {
                await expect(runChannelPushTrailing(w)).rejects.toThrow('send blew up');
            } finally {
                spy.mockRestore();
            }
            // Attempt 1 still holds the window; nobody was told.
            expect(await mockThrottleRedis.get(windowKey())).toMatch(new RegExp(`^${w.windowId}\\.t\\.`));
            expect((await runChannelPushTrailing(w)).outcome).toBe('sent');
            expect(sentWeb).toHaveBeenCalledTimes(1);
        }, 60_000);

        it('(c) a retry more than 30 s after a successful send finds the marker and does not send again', async () => {
            fakeNow(DAY);
            const w = await holdTwo();
            mockClearFails.next = true;
            await expect(runChannelPushTrailing(w)).rejects.toThrow('redis went away');
            expect(sentWeb).toHaveBeenCalledTimes(1);
            // 30 s later: the attempt window has expired, so only the marker remembers.
            await mockThrottleRedis.del(windowKey());
            expect((await runChannelPushTrailing(w)).outcome).toBe('superseded');
            expect(sentWeb).toHaveBeenCalledTimes(1);
            expect(trailingFor(DEVICE_READER).filter((t) => t.payload.windowId !== w.windowId)).toHaveLength(0);
        }, 60_000);

        it('(e) a carry written after the target window closed THROWS and keeps the set', async () => {
            fakeNow(DAY);
            const w = await holdTwo();
            // C opens the next window.
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'В', mentionUserIds: [DEVICE_READER] });
            const realNow = Date.now();
            mockBeforeNote.fn = () => jest.setSystemTime(realNow + 31_000);
            await expect(runChannelPushTrailing(w)).rejects.toThrow('window closed before the carry');
            const key = `channel-push-held:${DEVICE_READER}:${channelA}:${w.windowId}`;
            expect(await mockThrottleRedis.scard(key)).toBe(1);
            expect(trailingFor(DEVICE_READER).filter((t) => t.payload.windowId !== w.windowId)).toHaveLength(0);
        }, 60_000);

        it('(d) a job that runs while its own window is still open throws and keeps the set', async () => {
            fakeNow(DAY);
            await postToChannel(ctxFor(AUTHOR), channelA, { body: 'А', mentionUserIds: [DEVICE_READER] });
            await postToChannel(ctxFor(SECOND_AUTHOR), channelA, { body: 'Б', mentionUserIds: [DEVICE_READER] });
            const [w] = trailingFor(DEVICE_READER);
            await expect(runChannelPushTrailing(w!.payload)).rejects.toThrow('still open');
            const key = `channel-push-held:${DEVICE_READER}:${channelA}:${w!.payload.windowId}`;
            expect(await mockThrottleRedis.scard(key)).toBe(1);
            expect(sentWeb).not.toHaveBeenCalled();
        }, 60_000);
    });
});
