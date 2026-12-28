/**
 * #3793 — a push about a person, a channel post or a direct message is checked
 * again when it is SENT, not only when it was queued.
 *
 * Three jobs send them: `person-push-send`, the 06:00 `person-push-summary`
 * and `channel-push-trailing`. All three go through one predicate,
 * `recheckPushItems`, and this file executes each of them against a real
 * database. A direct message is sent through the real `sendDirectMessage` and
 * the captured payload is fed to the job, so the test holds the payload the
 * producer really writes.
 *
 * Every refusal has a control beside it: the same push, unchanged, goes out.
 */
const enqueueMock = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: (...a: unknown[]) => enqueueMock(...a),
}));

const sentWeb = jest.fn().mockResolvedValue({ sent: 1, retryable: 0 });
jest.mock('@/lib/notifications/web-push', () => ({
    ...(jest.requireActual('@/lib/notifications/web-push') as object),
    sendWebPushToPerson: (...a: unknown[]) => sentWeb(...a),
}));

const sentApns = jest.fn().mockResolvedValue({ sent: 1, retryable: 0 });
jest.mock('@/lib/notifications/apns', () => ({
    ...(jest.requireActual('@/lib/notifications/apns') as object),
    sendApnsToPerson: (...a: unknown[]) => sentApns(...a),
}));

/** The Redis half of the throttle has its own suite; here it only answers. */
const mockHeld: { items: Array<{ postId: string; reason: 'mention' | 'reply' }> } = { items: [] };
const mockCleared = jest.fn();
jest.mock('@/lib/channels/push-throttle', () => ({
    ...(jest.requireActual('@/lib/channels/push-throttle') as object),
    readHeldChannelPushes: async () => mockHeld.items,
    clearHeldChannelPushes: async (...a: unknown[]) => { mockCleared(...a); },
    wasChannelPushSent: async () => false,
    markChannelPushSent: async () => undefined,
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import pg from 'pg';

import { runChannelPushTrailing } from '@/app-layer/jobs/channel-push-trailing';
import { runPersonPushSend } from '@/app-layer/jobs/person-push-send';
import { runPersonPushSummary } from '@/app-layer/jobs/person-push-summary';
import type { PersonPushSendPayload } from '@/app-layer/jobs/types';
import { deleteDirectMessage, sendDirectMessage } from '@/app-layer/usecases/direct-messages';
import type { UserContext } from '@/app-layer/types';
import { hashForLookup } from '@/lib/security/encryption';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const READER = `u-recheck-reader-${randomUUID()}`;
const AUTHOR = `u-recheck-author-${randomUUID()}`;
const FARM = `t-recheck-${randomUUID()}`;
const FLAGS = ['social.channels', 'social.direct-messages'] as const;
let channelId = '';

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

const ctxFor = (userId: string): UserContext => ({
    requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test`,
});

async function setFlag(key: string, enabled: boolean): Promise<void> {
    await prisma.featureFlag.upsert({
        where: { key },
        create: { key, enabled },
        update: { enabled, cohorts: [] },
    });
}

async function post(authorUserId = AUTHOR): Promise<string> {
    return (await prisma.channelPost.create({
        data: { channelId, authorUserId, body: 'Тест' },
        select: { id: true },
    })).id;
}

async function conversation(state: 'REQUEST' | 'ACCEPTED' = 'ACCEPTED'): Promise<string> {
    return (await prisma.conversation.create({
        data: {
            state,
            initiatedByUserId: AUTHOR,
            participants: { create: [{ userId: AUTHOR }, { userId: READER }] },
        },
        select: { id: true },
    })).id;
}

const channelPush = (postId: string): PersonPushSendPayload => ({
    recipientUserId: READER,
    title: 'т',
    body: 'б',
    farmRelativePath: `/channels/${channelId}/posts/${postId}`,
    collapseKey: `channel-${channelId}-mention`,
    subject: { kind: 'CHANNEL_MENTION', channelId, postId },
});

const queued = (name: string) =>
    enqueueMock.mock.calls.filter((c) => c[0] === name).map((c) => c[1] as PersonPushSendPayload);

/** A real message, and the payload the producer queued for it. */
async function directMessage(conversationId: string): Promise<{ messageId: string; payload: PersonPushSendPayload }> {
    enqueueMock.mockClear();
    const { messageId } = await sendDirectMessage(ctxFor(AUTHOR), { conversationId, body: 'Здравей' });
    const [payload] = queued('person-push-send');
    enqueueMock.mockClear();
    return { messageId, payload: payload! };
}

const account = (data: Record<string, Date | null>) =>
    prisma.user.update({ where: { id: READER }, data });

/**
 * Fail the first database read of one `User` column, as a dropped connection
 * would. The recheck itself stays real: a mocked one cannot show that the real
 * one swallows the error.
 */
async function withFailedAccountRead<T>(column: string, run: () => Promise<T>): Promise<T> {
    const real = pg.Client.prototype.query as (...a: unknown[]) => unknown;
    let hits = 0;
    const spy = jest.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...a: unknown[]) {
        const text = typeof a[0] === 'string' ? a[0] : (a[0] as { text?: string }).text ?? '';
        if (hits === 0 && text.startsWith('SELECT') && text.includes(`"User"."${column}"`)) {
            hits += 1;
            const err = new Error('Connection terminated unexpectedly');
            // A pool passes a callback; a checked-out client awaits a promise.
            const callback = a.at(-1);
            if (typeof callback !== 'function') return Promise.reject(err);
            setImmediate(() => callback(err));
            return undefined;
        }
        return real.apply(this, a);
    } as never);
    try {
        return await run();
    } finally {
        spy.mockRestore();
        // The control: without a hit the test would have failed nothing.
        expect(hits).toBe(1);
    }
}

/** Both halves of the account question; each once had its own swallowed read. */
const ACCOUNT_COLUMNS = ['suspendedAt', 'deletionRequestedAt'] as const;

const unsettled = () =>
    prisma.personPushDeferral.count({ where: { recipientUserId: READER, settledAt: null } });

/** Each way an account stops being somebody to notify. */
const ACCOUNT_STATES: ReadonlyArray<[string, Record<string, Date>]> = [
    ['suspended', { suspendedAt: new Date() }],
    ['awaiting deletion', { deletionRequestedAt: new Date() }],
    ['terminated', { suspendedAt: new Date(), terminatedAt: new Date(), deletionRequestedAt: new Date() }],
    ['erased', { pseudonymisedAt: new Date() }],
];

/** Each change that makes one channel post something not to tell about. */
const CHANNEL_CHANGES: ReadonlyArray<[string, (postId: string) => Promise<unknown>]> = [
    ['muted the channel', () => prisma.channelMembership.updateMany({ where: { userId: READER }, data: { mutedAt: new Date() } })],
    ['was banned from it', () => prisma.channelMembership.updateMany({ where: { userId: READER }, data: { bannedAt: new Date() } })],
    ['left it', () => prisma.channelMembership.deleteMany({ where: { userId: READER } })],
    ['blocked the author', () => prisma.userBlock.create({ data: { blockerUserId: READER, blockedUserId: AUTHOR } })],
    ['was blocked by the author', () => prisma.userBlock.create({ data: { blockerUserId: AUTHOR, blockedUserId: READER } })],
    ['lost the post to its author deleting it', (id) => prisma.channelPost.update({ where: { id }, data: { deletedAt: new Date() } })],
    ['lost the post to moderation', (id) => prisma.channelPost.update({ where: { id }, data: { removedByModerationAt: new Date() } })],
    ['lost the post to the automatic hide', (id) => prisma.channelPost.update({ where: { id }, data: { autoHiddenAt: new Date() } })],
    ['no longer has the channels flag', () => setFlag('social.channels', false)],
];

describeFn('#3793 — a social push is checked again when it is sent', () => {
    beforeAll(async () => {
        await prisma.$connect();
        channelId = (await prisma.channel.create({
            data: { key: `crop:recheck-${randomUUID()}`, nameBg: 'Тест', nameEn: 'T', kind: 'CROP' },
            select: { id: true },
        })).id;
        await prisma.tenant.create({ data: { id: FARM, slug: `rch-${randomUUID()}`.slice(0, 40), name: 'ЗК Тест' } });
        for (const id of [READER, AUTHOR]) {
            const email = `${id}@example.test`;
            await prisma.user.create({ data: { id, email, emailHash: hashForLookup(email), uiLanguage: 'bg' } });
        }
        await prisma.tenantMembership.create({ data: { tenantId: FARM, userId: READER, role: 'EDITOR', status: 'ACTIVE' } });
        await prisma.pushSubscription.create({
            data: {
                tenantId: FARM, userId: READER, platform: 'WEB',
                endpoint: `https://push.example.test/${randomUUID()}`, p256dh: 'k', auth: 'a',
            },
        });
    }, 120_000);

    beforeEach(async () => {
        jest.useRealTimers();
        enqueueMock.mockClear();
        sentWeb.mockClear();
        mockCleared.mockClear();
        mockHeld.items = [];
        for (const key of FLAGS) await setFlag(key, true);
        await prisma.personPushDeferral.deleteMany({ where: { recipientUserId: READER } });
        await prisma.userBlock.deleteMany({ where: { blockerUserId: { in: [READER, AUTHOR] } } });
        await prisma.channelMembership.deleteMany({ where: { channelId } });
        await prisma.channelMembership.create({ data: { channelId, userId: READER } });
        await account({ suspendedAt: null, terminatedAt: null, deletionRequestedAt: null, pseudonymisedAt: null });
        fakeNow(DAY);
    });

    afterAll(async () => {
        jest.useRealTimers();
        await prisma.featureFlag.deleteMany({ where: { key: { in: [...FLAGS] } } });
        await prisma.personPushDeferral.deleteMany({ where: { recipientUserId: READER } });
        await prisma.userBlock.deleteMany({ where: { blockerUserId: { in: [READER, AUTHOR] } } });
        await prisma.conversation.deleteMany({ where: { initiatedByUserId: AUTHOR } });
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.pushSubscription.deleteMany({ where: { userId: READER } });
        await prisma.tenantMembership.deleteMany({ where: { userId: READER } });
        await prisma.user.deleteMany({ where: { id: { in: [READER, AUTHOR] } } });
        await prisma.tenant.deleteMany({ where: { id: FARM } });
        await prisma.$disconnect();
    });

    describe('person-push-send, about a channel post', () => {
        it('goes out when nothing has changed (the control)', async () => {
            expect(await runPersonPushSend(channelPush(await post()))).toEqual({ attempted: 1, delivered: 1 });
            expect(sentWeb).toHaveBeenCalledTimes(1);
        }, 60_000);

        it.each(CHANNEL_CHANGES)('is dropped when the person %s', async (_name, change) => {
            const id = await post();
            await change(id);
            expect(await runPersonPushSend(channelPush(id))).toEqual({ attempted: 0, delivered: 0 });
            expect(sentWeb).not.toHaveBeenCalled();
        }, 60_000);

        it('the direct-message flag has no say over it', async () => {
            await setFlag('social.direct-messages', false);
            expect((await runPersonPushSend(channelPush(await post()))).delivered).toBe(1);
        }, 60_000);
    });

    describe('person-push-send, whatever it is about', () => {
        it.each(ACCOUNT_STATES)('is dropped for an account that is %s', async (_name, state) => {
            const id = await post();
            await account(state);
            expect((await runPersonPushSend(channelPush(id))).delivered).toBe(0);
            // The digest and the summary carry no subject; they stop here too.
            const digest = { ...channelPush(id), subject: undefined, farmRelativePath: '/channels/for-you' };
            expect((await runPersonPushSend(digest)).delivered).toBe(0);
            expect(sentWeb).not.toHaveBeenCalled();
        }, 60_000);

        it.each(ACCOUNT_COLUMNS)('is retried, not dropped and not sent, when %s cannot be read', async (column) => {
            const push = channelPush(await post());
            await expect(withFailedAccountRead(column, () => runPersonPushSend(push))).rejects.toThrow(/terminated unexpectedly/);
            expect(sentWeb).not.toHaveBeenCalled();
            // The retry, with the database back.
            expect((await runPersonPushSend(push)).delivered).toBe(1);
        }, 60_000);

        it('a push with no subject still goes out, unless it opens a channel page that is switched off', async () => {
            const digest = { ...channelPush('x'), subject: undefined, farmRelativePath: '/channels/for-you' };
            const summary = { ...digest, farmRelativePath: null };
            expect((await runPersonPushSend(digest)).delivered).toBe(1);
            await setFlag('social.channels', false);
            expect((await runPersonPushSend(digest)).delivered).toBe(0);
            expect((await runPersonPushSend(summary)).delivered).toBe(1);
        }, 60_000);
    });

    describe('person-push-send, about a direct message', () => {
        it('goes out when nothing has changed, a first request included (the control)', async () => {
            for (const state of ['ACCEPTED', 'REQUEST'] as const) {
                const { payload } = await directMessage(await conversation(state));
                expect((await runPersonPushSend(payload)).delivered).toBe(1);
            }
            // Channels off says nothing about direct messages.
            await setFlag('social.channels', false);
            const { payload } = await directMessage(await conversation());
            expect((await runPersonPushSend(payload)).delivered).toBe(1);
        }, 60_000);

        it.each<[string, (c: string, m: string) => Promise<unknown>]>([
            ['the person blocked the sender', () => prisma.userBlock.create({ data: { blockerUserId: READER, blockedUserId: AUTHOR } })],
            ['the sender blocked the person', () => prisma.userBlock.create({ data: { blockerUserId: AUTHOR, blockedUserId: READER } })],
            ['the sender deleted the message', (_c, m) => deleteDirectMessage(ctxFor(AUTHOR), m)],
            ['the person declined the request', (id) => prisma.conversation.update({ where: { id }, data: { state: 'DECLINED' } })],
            ['the person left the conversation', (conversationId) => prisma.conversationParticipant.updateMany({ where: { conversationId, userId: READER }, data: { leftAt: new Date() } })],
            ['the conversation is gone', (id) => prisma.conversation.delete({ where: { id } })],
            ['direct messages are switched off', () => setFlag('social.direct-messages', false)],
        ])('is dropped when %s', async (_name, change) => {
            const c = await conversation();
            const { messageId, payload } = await directMessage(c);
            await change(c, messageId);
            expect((await runPersonPushSend(payload)).delivered).toBe(0);
            expect(sentWeb).not.toHaveBeenCalled();
        }, 60_000);

        it('offers «Отговори» on the phone only where writing back is taken (#4079)', async () => {
            const phone = await prisma.pushSubscription.create({
                data: {
                    tenantId: FARM, userId: READER, platform: 'IOS',
                    deviceToken: randomUUID().replaceAll('-', ''), apnsEnvironment: 'DEVELOPMENT',
                },
                select: { id: true },
            });
            try {
                const categories: Record<string, unknown> = {};
                for (const state of ['ACCEPTED', 'REQUEST'] as const) {
                    sentApns.mockClear();
                    const id = await conversation(state);
                    const { payload } = await directMessage(id);
                    await runPersonPushSend(payload);
                    const sent = sentApns.mock.calls[0]?.[1] as { category?: string; link: string };
                    expect(sent.link).toMatch(new RegExp(`/exchange/threads/dm/${id}$`));
                    categories[state] = sent.category;
                    // The rule itself: what the other person's own answer meets.
                    const answer = sendDirectMessage(ctxFor(READER), { conversationId: id, body: 'Да' });
                    if (state === 'ACCEPTED') await expect(answer).resolves.toBeDefined();
                    else await expect(answer).rejects.toThrow();
                }
                expect(categories).toEqual({ ACCEPTED: 'DM_MESSAGE', REQUEST: undefined });
            } finally {
                await prisma.pushSubscription.delete({ where: { id: phone.id } });
            }
        }, 60_000);

        it('a queued job from an older image, with no commit instant, is still sent', async () => {
            const { payload } = await directMessage(await conversation());
            expect((await runPersonPushSend({ ...payload, occurredAt: undefined })).delivered).toBe(1);
        }, 60_000);

        it('deleting one message does not silence the next one', async () => {
            const c = await conversation();
            const first = await directMessage(c);
            fakeNow(new Date(DAY.getTime() + 5_000));
            const second = await directMessage(c);
            await deleteDirectMessage(ctxFor(AUTHOR), first.messageId);
            expect((await runPersonPushSend(first.payload)).delivered).toBe(0);
            expect((await runPersonPushSend(second.payload)).delivered).toBe(1);
        }, 60_000);
    });

    describe('the 06:00 summary', () => {
        /**
         * Hold a push after 23:00 the way the worker does: a little LATER than
         * the message was written, so a row stamped with its own time could
         * not be mistaken for one stamped with the message's.
         */
        async function hold(payload: PersonPushSendPayload): Promise<void> {
            fakeNow(new Date(Math.max(Date.now(), NIGHT.getTime()) + 2_000));
            await runPersonPushSend(payload);
            expect(sentWeb).not.toHaveBeenCalled();
        }
        async function summary() {
            fakeNow(new Date('2026-11-15T04:00:30Z')); // 06:00:30 Sofia
            enqueueMock.mockClear();
            const r = await runPersonPushSummary({ recipientUserId: READER, nightKey: '2026-11-14' });
            return { r, pushes: queued('person-push-send') };
        }

        it('counts everything when nothing has changed (the control)', async () => {
            await hold(channelPush(await post()));
            const dm = await directMessage(await conversation());
            await hold(dm.payload);
            const { r, pushes } = await summary();
            expect(r).toEqual({ count: 2, delivered: 1 });
            expect(pushes[0]!.body).toContain('Нови през нощта: 2');
            expect(await unsettled()).toBe(0);
        }, 60_000);

        it('names only what is left, and links to it when that is one thing', async () => {
            const [gone, kept] = [await post(), await post()];
            await hold(channelPush(gone));
            await hold(channelPush(kept));
            const c = await conversation();
            const dm = await directMessage(c);
            await hold(dm.payload);
            await prisma.channelPost.update({ where: { id: gone }, data: { deletedAt: new Date() } });
            await deleteDirectMessage(ctxFor(AUTHOR), dm.messageId);
            const { r, pushes } = await summary();
            expect(r).toEqual({ count: 1, delivered: 1 });
            expect(pushes[0]!.body).toContain('Нови през нощта: 1');
            expect(pushes[0]!.farmRelativePath).toBe(`/channels/${channelId}/posts/${kept}`);
            // The dropped rows are settled as well, or they would come back tomorrow.
            expect(await unsettled()).toBe(0);
        }, 60_000);

        it.each([...CHANNEL_CHANGES])('sends nothing and clears the rows when the person %s', async (_name, change) => {
            const id = await post();
            await hold(channelPush(id));
            await change(id);
            const { r, pushes } = await summary();
            expect(r).toEqual({ count: 0, delivered: 0 });
            expect(pushes).toHaveLength(0);
            expect(await unsettled()).toBe(0);
        }, 60_000);

        it.each(ACCOUNT_STATES)('sends nothing and clears the rows for an account that is %s', async (_name, state) => {
            await hold(channelPush(await post()));
            await account(state);
            const { r, pushes } = await summary();
            expect(r).toEqual({ count: 0, delivered: 0 });
            expect(pushes).toHaveLength(0);
            expect(await unsettled()).toBe(0);
        }, 60_000);

        it.each(ACCOUNT_COLUMNS)('keeps the night when %s cannot be read', async (column) => {
            await hold(channelPush(await post()));
            await expect(withFailedAccountRead(column, summary)).rejects.toThrow(/terminated unexpectedly/);
            expect(queued('person-push-send')).toHaveLength(0);
            expect(await unsettled()).toBe(1);
            expect((await summary()).r).toEqual({ count: 1, delivered: 1 });
        }, 60_000);

        it('a row from an older image (no subject, or no commit instant) is still counted', async () => {
            await hold({ ...channelPush('x'), subject: undefined });
            const { payload } = await directMessage(await conversation());
            await hold({ ...payload, occurredAt: undefined });
            expect((await summary()).r).toEqual({ count: 2, delivered: 1 });
        }, 60_000);

        it('asks the database the same number of times for one held post and for twenty', async () => {
            const cost = async (n: number): Promise<number> => {
                fakeNow(NIGHT);
                for (let i = 0; i < n; i++) await hold(channelPush(await post()));
                const spy = jest.spyOn(pg.Client.prototype, 'query');
                try {
                    expect((await summary()).r.count).toBe(n);
                    return spy.mock.calls.length;
                } finally {
                    spy.mockRestore();
                }
            };
            const one = await cost(1);
            const twenty = await cost(20);
            console.log(`[person-push-recheck] summary: ${one} statement(s) for 1 held post, ${twenty} for 20`);
            expect(one).toBeGreaterThan(0);
            expect(twenty).toBe(one);
        }, 120_000);
    });

    describe('the end-of-window push', () => {
        async function trailing() {
            mockHeld.items = [{ postId: await post(), reason: 'mention' }];
            return () => runChannelPushTrailing({ recipientUserId: READER, channelId, windowId: randomUUID() });
        }

        it('goes out when nothing has changed (the control)', async () => {
            expect((await (await trailing())()).outcome).toBe('sent');
        }, 60_000);

        it.each(ACCOUNT_COLUMNS)('keeps the held posts when %s cannot be read', async (column) => {
            const run = await trailing();
            await expect(withFailedAccountRead(column, run)).rejects.toThrow(/terminated unexpectedly/);
            expect(sentWeb).not.toHaveBeenCalled();
            expect(mockCleared).not.toHaveBeenCalled();
            expect((await run()).outcome).toBe('sent');
        }, 60_000);

        it.each<[string, () => Promise<unknown>]>([
            ...ACCOUNT_STATES.map(([name, s]): [string, () => Promise<unknown>] => [`the account is ${name}`, () => account(s)]),
            ['channels are switched off', () => setFlag('social.channels', false)],
        ])('stands down, day or night, when %s', async (_name, change) => {
            const run = await trailing();
            await change();
            expect((await run()).outcome).toBe('not_reachable');
            fakeNow(NIGHT);
            expect((await run()).outcome).toBe('not_reachable');
            expect(sentWeb).not.toHaveBeenCalled();
            expect(await unsettled()).toBe(0);
            // The held posts are cleared, so nothing announces them later.
            expect(mockCleared).toHaveBeenCalledTimes(2);
        }, 60_000);
    });
});
