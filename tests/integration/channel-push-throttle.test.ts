/**
 * One push per person per channel per 30 s (owner ruling 2026-12-21) — the
 * WIRING, executed through `postToChannel` / `replyToPost` against a real
 * database.
 *
 * `tests/unit/channel-push-throttle.test.ts` executes the claim itself. This
 * asserts the claim sits on the push path and NOT on the SSE path: a second
 * mention inside the window still reaches an open app, and only the background
 * push is held back.
 *
 * The claim runs against `ioredis-mock` (it honours `SET … EX … NX`), injected
 * by wrapping the real `claimChannelPushSlot`. `@/lib/redis` is deliberately
 * NOT mocked: the notification bus reads it too, and a Redis there would move
 * the bus out of process and make every SSE count below asynchronous.
 */
const enqueueMock = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: (...a: unknown[]) => enqueueMock(...a),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const throttleRedis = new (require('ioredis-mock'))();
jest.mock('@/lib/channels/push-throttle', () => {
    const actual = jest.requireActual('@/lib/channels/push-throttle');
    return {
        ...actual,
        claimChannelPushSlot: (u: string, c: string) => actual.claimChannelPushSlot(u, c, throttleRedis),
    };
});

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { joinChannel, postToChannel, replyToPost } from '@/app-layer/usecases/channels';
import {
    subscribeToChannelActivity,
    getNotificationBusMode,
    __resetNotificationBusForTests,
    type NotificationEvent,
} from '@/lib/notifications/notification-bus';
import type { UserContext } from '@/app-layer/types';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const AUTHOR = `u-throttle-author-${randomUUID()}`;
const SECOND_AUTHOR = `u-throttle-author2-${randomUUID()}`;
const READER = `u-throttle-reader-${randomUUID()}`;
const OTHER_READER = `u-throttle-other-${randomUUID()}`;
let channelA = '';
let channelB = '';

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

function listen(userId: string): { got: NotificationEvent[]; stop: () => void } {
    const got: NotificationEvent[] = [];
    const stop = subscribeToChannelActivity({ userId, send: (e) => got.push(e) });
    return { got, stop };
}

const pushesFor = (userId: string) =>
    enqueueMock.mock.calls
        .filter((c) => c[0] === 'person-push-send')
        .map((c) => c[1] as Record<string, unknown>)
        .filter((p) => p.recipientUserId === userId);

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
        for (const ch of [channelA, channelB]) {
            for (const u of [AUTHOR, SECOND_AUTHOR, READER, OTHER_READER]) await joinChannel(ctxFor(u), ch);
        }
    }, 120_000);

    afterAll(async () => {
        await prisma.channel.deleteMany({ where: { id: { in: [channelA, channelB] } } });
        await prisma.$disconnect();
    });

    beforeEach(async () => {
        __resetNotificationBusForTests();
        enqueueMock.mockClear();
        await throttleRedis.flushall();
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

    it('a mention and then a reply in the same channel are ONE interruption', async () => {
        const parent = await postToChannel(ctxFor(READER), channelA, { body: 'Въпрос' });
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Спомен', mentionUserIds: [READER] });
        await replyToPost(ctxFor(SECOND_AUTHOR), parent.postId, { body: 'Отговор' });
        expect(pushesFor(READER)).toHaveLength(1);
    }, 60_000);

    it('the window is per CHANNEL and per PERSON (the controls)', async () => {
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'А', mentionUserIds: [READER] });
        // Another channel inside the window: its own push.
        await postToChannel(ctxFor(AUTHOR), channelB, { body: 'Б', mentionUserIds: [READER] });
        // Another person in the same channel: their own push.
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'В', mentionUserIds: [OTHER_READER] });
        expect(pushesFor(READER)).toHaveLength(2);
        expect(pushesFor(OTHER_READER)).toHaveLength(1);
    }, 60_000);

    it('once the window has passed, the next mention pushes again', async () => {
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Едно', mentionUserIds: [READER] });
        await throttleRedis.flushall(); // what the 30 s expiry does
        await postToChannel(ctxFor(AUTHOR), channelA, { body: 'Две', mentionUserIds: [READER] });
        expect(pushesFor(READER)).toHaveLength(2);
    }, 60_000);
});
