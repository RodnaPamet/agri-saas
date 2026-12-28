/**
 * The person-scoped push — #2987 PR B.
 *
 * The tenantless sibling of `push-send`, and three of its properties are new
 * rather than inherited:
 *
 *   - the preference is the STRICTEST of a person's per-farm rows, because a
 *     tenantless event belongs to none of those farms;
 *   - quiet hours SUPPRESS rather than defer, because a tenantless event
 *     writes no `Notification` row and a summary would have nothing to count
 *     (#3020);
 *   - the device counts are DEDUPED per transport's own identity, because
 *     `PushSubscription` is one row per (tenant, user, endpoint) and one
 *     physical device registered in two farms is two rows.
 *
 * `push-send`'s two hard-won properties are inherited and re-asserted anyway:
 * one failing transport must not cost the other, and `delivered` counts
 * transports that reached a DEVICE rather than calls that returned — #2171,
 * where neither transport throws, so `delivered += 1` inside a `try` counted
 * an unconfigured transport as a success.
 */
const webPush = jest.fn();
const apns = jest.fn();
const warn = jest.fn();
const info = jest.fn();

/** What the one privileged read returns. */
let preferenceRows: Array<{ delivery: string }> = [];
let subscriptionRows: Array<{
    platform: string;
    deviceToken: string | null;
    endpoint: string | null;
}> = [
    { platform: 'WEB', deviceToken: null, endpoint: 'https://push.example/a' },
    { platform: 'IOS', deviceToken: 'tok-1', endpoint: null },
];

/**
 * Mocked at the `runWithoutRls` seam the resolver actually uses.
 *
 * The REASON is asserted, not ignored: a call that passed an unknown reason
 * would throw in production (`rls-middleware` checks it against the union) and
 * a mock that accepted anything would hide that.
 */
const bypassReasons: string[] = [];
/** Every `PersonPushDeferral` row the job wrote (#3020). */
const deferralsWritten: Record<string, unknown>[] = [];
jest.mock('@/lib/db/rls-middleware', () => ({
    __esModule: true,
    runWithoutRls: (opts: { reason: string }, cb: (db: unknown) => unknown) => {
        bypassReasons.push(opts.reason);
        return cb({
            userNotificationPreference: { findMany: async () => preferenceRows },
            pushSubscription: { findMany: async () => subscriptionRows },
            // #3020's deferral row. Captured rather than discarded, so this
            // suite can assert WHAT was held and not merely that nothing was
            // sent — a double that swallowed the write would leave the hold
            // indistinguishable from the drop it replaced.
            personPushDeferral: {
                createMany: async (args: { data: Record<string, unknown>[] }) => {
                    deferralsWritten.push(...args.data);
                    return { count: args.data.length };
                },
            },
        });
    },
}));

/**
 * The farms the recipient belongs to, oldest ACTIVE first.
 *
 * Mocked at `listMyFarms` rather than at Prisma on purpose: the three clauses
 * and the ordering are that usecase's, argued in its own docblock, and a
 * second spelling here would be the thing the job deliberately does not have.
 * What this double controls is the ANSWER, not the predicate.
 */
let recipientFarms: Array<{ slug: string }> = [{ slug: 'zk-pobeda' }];
/** Who was asked, so "it never asked" is observable rather than inferred. */
const farmLookups: string[] = [];
/**
 * The queue, captured (#3020). Mocked rather than driven because there is no
 * Redis in a unit suite — and the capture is what lets the hold be asserted:
 * the `jobId` is the whole mechanism for "one summary per person per night",
 * since BullMQ refuses a duplicate. Whether it then dedupes is BullMQ's
 * contract; that the key is STABLE is ours.
 */
interface EnqueuedJob {
    name: string;
    payload: Record<string, unknown>;
    options?: Record<string, unknown>;
}
const enqueued: EnqueuedJob[] = [];
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: async (
        name: string,
        payload: Record<string, unknown>,
        options?: Record<string, unknown>,
    ) => {
        enqueued.push({ name, payload, options });
    },
}));

jest.mock('@/app-layer/usecases/my-farms', () => ({
    __esModule: true,
    listMyFarms: async (userId: string) => {
        farmLookups.push(userId);
        return recipientFarms;
    },
}));

/**
 * The send-time recheck (#3793) is a set of database questions, so it is
 * answered here and executed in `tests/integration/person-push-recheck`.
 */
const recheck = jest.fn();
jest.mock('@/app-layer/notifications/push-recheck', () => ({
    __esModule: true,
    recheckPushItems: (...a: unknown[]) => recheck(...a),
}));

jest.mock('@/lib/notifications/web-push', () => ({
    __esModule: true,
    sendWebPushToPerson: (...a: unknown[]) => webPush(...a),
}));
jest.mock('@/lib/notifications/apns', () => ({
    __esModule: true,
    sendApnsToPerson: (...a: unknown[]) => apns(...a),
}));
jest.mock('@/lib/observability/logger', () => ({
    __esModule: true,
    logger: { warn: (...a: unknown[]) => warn(...a), info: (...a: unknown[]) => info(...a) },
}));

import { runPersonPushSend } from '@/app-layer/jobs/person-push-send';
import { strictestPreference, DELIVERY_STRICTNESS } from '@/app-layer/notifications/person-delivery';

const INPUT = {
    recipientUserId: 'u-recipient',
    title: 'Споменаха Ви',
    body: 'Някой Ви спомена в «Пшеница».',
    farmRelativePath: '/channels/ch-1',
    collapseKey: 'channel-ch-1-mention',
};

/** 12:00 Sofia — comfortably outside the 22:00–06:00 quiet window. */
const AWAKE = new Date('2026-11-13T10:00:00Z');
/** 23:30 Sofia. */
const ASLEEP = new Date('2026-11-13T21:30:00Z');

function at(when: Date): void {
    jest.useFakeTimers({ now: when, doNotFake: ['nextTick', 'setImmediate'] });
}

beforeEach(() => {
    jest.clearAllMocks();
    bypassReasons.length = 0;
    // #3020's captures. Cleared per test for the reason `jest.clearAllMocks`
    // does not cover them: these are plain arrays, not mocks, so a stale entry
    // would make the NEXT test's "one row" assertion pass on the previous
    // test's row.
    deferralsWritten.length = 0;
    enqueued.length = 0;
    preferenceRows = [];
    recipientFarms = [{ slug: 'zk-pobeda' }];
    farmLookups.length = 0;
    subscriptionRows = [
        { platform: 'WEB', deviceToken: null, endpoint: 'https://push.example/a' },
        { platform: 'IOS', deviceToken: 'tok-1', endpoint: null },
    ];
    recheck.mockImplementation(async (_id: string, items: unknown[]) => ({
        kept: items, dropped: {}, acceptedConversationIds: new Set(['c-open']),
    }));
    webPush.mockResolvedValue({ sent: 1, retryable: 0 });
    apns.mockResolvedValue({ sent: 1, retryable: 0 });
    at(AWAKE);
});

afterEach(() => {
    jest.useRealTimers();
});

describe('the strictest preference wins', () => {
    it('orders IMMEDIATE < DAILY_DIGEST < DISABLED', () => {
        // Asserted against the exported ORDER rather than restated, so the
        // policy has one definition. A second copy here is how the two come to
        // disagree.
        expect(DELIVERY_STRICTNESS).toEqual(['IMMEDIATE', 'DAILY_DIGEST', 'DISABLED']);
    });

    it('returns null for a person with NO rows — which means IMMEDIATE', () => {
        // The state nearly every person is in: the table has zero rows in
        // production. Reading absence as DISABLED would silence the feature
        // for everybody while looking like it worked.
        expect(strictestPreference([])).toBeNull();
    });

    it('picks DISABLED over IMMEDIATE, whichever order the rows arrive in', () => {
        // Both orders, because a `reduce` that kept the LAST value would pass
        // one of them and fail the other — and `findMany` makes no ordering
        // promise.
        expect(strictestPreference([
            { delivery: 'IMMEDIATE' }, { delivery: 'DISABLED' },
        ] as never)).toBe('DISABLED');
        expect(strictestPreference([
            { delivery: 'DISABLED' }, { delivery: 'IMMEDIATE' },
        ] as never)).toBe('DISABLED');
    });

    it('picks DAILY_DIGEST over IMMEDIATE but not over DISABLED', () => {
        expect(strictestPreference([
            { delivery: 'IMMEDIATE' }, { delivery: 'DAILY_DIGEST' },
        ] as never)).toBe('DAILY_DIGEST');
        expect(strictestPreference([
            { delivery: 'DAILY_DIGEST' }, { delivery: 'DISABLED' },
        ] as never)).toBe('DISABLED');
    });

    it('a single IMMEDIATE row stays IMMEDIATE — the positive control', () => {
        // Without this, a function that always returned DISABLED would satisfy
        // every case above.
        expect(strictestPreference([{ delivery: 'IMMEDIATE' }] as never)).toBe('IMMEDIATE');
    });
});

describe('the recheck at send time (#3793)', () => {
    it('a dropped push reaches neither transport and asks for no farm', async () => {
        recheck.mockResolvedValue({ kept: [], dropped: { blocked: 1 }, acceptedConversationIds: new Set() });
        expect(await runPersonPushSend(INPUT)).toEqual({ attempted: 0, delivered: 0 });
        expect(webPush).not.toHaveBeenCalled();
        expect(apns).not.toHaveBeenCalled();
        expect(farmLookups).toHaveLength(0);
    });

    it('a recheck that cannot be answered throws, so the job is retried', async () => {
        recheck.mockRejectedValue(new Error('database away'));
        await expect(runPersonPushSend(INPUT)).rejects.toThrow('database away');
        expect(webPush).not.toHaveBeenCalled();
    });

    it('a push held for quiet hours is not asked about — the summary asks', async () => {
        at(ASLEEP);
        await runPersonPushSend(INPUT);
        expect(recheck).not.toHaveBeenCalled();
        expect(deferralsWritten).toHaveLength(1);
    });
});

describe('the awake path', () => {
    it('attempts BOTH transports and reports two deliveries', async () => {
        const r = await runPersonPushSend(INPUT);

        expect(r).toEqual({ attempted: 2, delivered: 2 });
        expect(webPush).toHaveBeenCalledTimes(1);
        expect(apns).toHaveBeenCalledTimes(1);
        // The recipient, and the payload's own fields — never a tenant, which
        // this job does not have.
        expect(apns.mock.calls[0][0]).toBe('u-recipient');
        expect(apns.mock.calls[0][1]).toMatchObject({
            title: INPUT.title,
            body: INPUT.body,
            collapseId: INPUT.collapseKey,
        });
    });

    it('reads devices and preferences under the DECLARED bypass reason', async () => {
        await runPersonPushSend(INPUT);
        // One block holding both reads — see the site ceiling's note in
        // `no-untyped-rls-bypass`.
        expect(bypassReasons).toEqual(['person-push-devices']);
    });

    it('passes `undefined` for a null path, never the string "null"', async () => {
        await runPersonPushSend({ ...INPUT, farmRelativePath: null });
        expect(apns.mock.calls[0][1].link).toBeUndefined();
        expect(webPush.mock.calls[0][1].url).toBeUndefined();
    });

    it('one failing transport does NOT cost the other', async () => {
        // A person may hold a phone and a browser, and #2171's accounting is
        // what makes this readable: `delivered` counts transports that reached
        // a DEVICE, so a transport that returned having sent nothing is
        // attempted-and-not-delivered.
        apns.mockResolvedValue({ sent: 0, retryable: 1 });

        const r = await runPersonPushSend(INPUT);

        expect(r).toEqual({ attempted: 2, delivered: 1 });
        expect(webPush).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
            'person-push.transport_failed',
            expect.objectContaining({ transport: 'apns' }),
        );
    });

    it('counts a transport that SENT NOTHING as undelivered', async () => {
        // The #2171 regression in its purest form: neither transport throws,
        // so a `delivered += 1` on the absence of a throw would report two.
        webPush.mockResolvedValue({ sent: 0, retryable: 0 });
        apns.mockResolvedValue({ sent: 0, retryable: 0 });

        expect(await runPersonPushSend(INPUT)).toEqual({ attempted: 2, delivered: 0 });
    });
});

describe('«Отговори» on the lock screen (#4079)', () => {
    const dm = (conversationId: string) => ({
        ...INPUT,
        farmRelativePath: `/exchange/threads/dm/${conversationId}`,
        subject: { kind: 'DIRECT_MESSAGE' as const, conversationId },
    });

    it('is offered for a direct message in an accepted conversation, which `link` names', async () => {
        await runPersonPushSend(dm('c-open'));
        expect(apns.mock.calls[0][1]).toEqual({
            title: INPUT.title,
            body: INPUT.body,
            collapseId: INPUT.collapseKey,
            category: 'DM_MESSAGE',
            link: '/t/zk-pobeda/exchange/threads/dm/c-open',
        });
        // The browser has no such button and its payload is the old one.
        expect(webPush.mock.calls[0][1]).toEqual({
            title: INPUT.title,
            body: INPUT.body,
            url: '/t/zk-pobeda/exchange/threads/dm/c-open',
            tag: INPUT.collapseKey,
        });
    });

    it.each([
        ['a request, which cannot be answered by writing', dm('c-request')],
        ['a channel mention', { ...INPUT, subject: { kind: 'CHANNEL_MENTION' as const, channelId: 'ch-1', postId: 'p' } }],
        ['a channel reply', { ...INPUT, subject: { kind: 'CHANNEL_REPLY' as const, channelId: 'ch-1', postId: 'p' } }],
        ['a push that names nothing', INPUT],
    ])('is not offered for %s', async (_name, input) => {
        await runPersonPushSend(input);
        expect(apns).toHaveBeenCalledTimes(1);
        expect(apns.mock.calls[0][1]).not.toHaveProperty('category');
    });

    it('is not offered when there is no link to read the conversation from', async () => {
        recipientFarms = [];
        await runPersonPushSend(dm('c-open'));
        expect(apns).toHaveBeenCalledTimes(1);
        expect(apns.mock.calls[0][1]).not.toHaveProperty('category');
    });
});

describe('the deep link names a farm, because every page in this product does', () => {
    /**
     * #2932 is the whole of this block. `push-summary` sent `/notifications`,
     * which is not a page: the web service worker opened a 404 and iOS had no
     * `PushLink` case, so the push merely opened the app. 19 of 19 production
     * `Notification.linkUrl` rows start with `/t/`; that job was the only
     * violator, and it had a test pinning the bare path.
     *
     * A channel post and a direct message are tenantless, so the slug cannot
     * come from the enqueuing usecase — it is resolved HERE, for the
     * recipient.
     */
    it('composes `/t/{slug}` + the path, on BOTH transports', async () => {
        await runPersonPushSend(INPUT);

        expect(webPush.mock.calls[0][1].url).toBe('/t/zk-pobeda/channels/ch-1');
        expect(apns.mock.calls[0][1].link).toBe('/t/zk-pobeda/channels/ch-1');
        expect(farmLookups).toEqual(['u-recipient']);
    });

    it('takes the FIRST farm, which is `listMyFarms` oldest-active ordering', async () => {
        // Two assertions and not one: "it picks farms[0]" is satisfied by any
        // implementation that picks A when A is the only candidate, so the
        // second half reorders the same set and requires the answer to move.
        recipientFarms = [{ slug: 'first' }, { slug: 'second' }, { slug: 'third' }];
        await runPersonPushSend(INPUT);
        expect(apns.mock.calls[0][1].link).toBe('/t/first/channels/ch-1');

        jest.clearAllMocks();
        webPush.mockResolvedValue({ sent: 1, retryable: 0 });
        apns.mockResolvedValue({ sent: 1, retryable: 0 });
        recipientFarms = [{ slug: 'third' }, { slug: 'first' }, { slug: 'second' }];
        await runPersonPushSend(INPUT);
        expect(apns.mock.calls[0][1].link).toBe('/t/third/channels/ch-1');
    });

    it('sends NO link rather than a bare path when the person has no farm', async () => {
        // The direction matters. A bare `/channels/ch-1` is the defect, not
        // the fallback: agrent-ios keeps bare paths deliberately unhandled, so
        // nothing on the client would resolve one. An absent key means the
        // push still arrives and simply does not navigate.
        recipientFarms = [];

        const r = await runPersonPushSend(INPUT);

        expect(apns.mock.calls[0][1].link).toBeUndefined();
        expect(webPush.mock.calls[0][1].url).toBeUndefined();
        // Reach preserved — this is the half a "refuse to send" fix loses.
        expect(r).toEqual({ attempted: 2, delivered: 2 });
        expect(warn).toHaveBeenCalledWith(
            'person-push.link_unresolved',
            expect.objectContaining({ collapseKey: 'channel-ch-1-mention', farms: 0 }),
        );
    });

    it('never looks a farm up for a notification that navigates nowhere', async () => {
        await runPersonPushSend({ ...INPUT, farmRelativePath: null });
        expect(farmLookups).toEqual([]);
    });

    it('does not look a farm up for a push it is HOLDING', async () => {
        // The resolution sits after both delivery gates, so a held or
        // suppressed push costs no query. Asserted because the obvious
        // placement — beside the other destructuring at the top — is one line
        // earlier and wrong.
        //
        // It matters more since #3020 than when it was written: the slug is
        // resolved for the RECIPIENT at SEND time, and a held push is sent by
        // a different job hours later, by which time the person's farms may
        // differ. Resolving here would bake in last night's answer.
        at(ASLEEP);
        await runPersonPushSend(INPUT);
        expect(farmLookups).toEqual([]);
    });
});

describe('the suppressions', () => {
    it('QUIET HOURS now HOLD rather than drop, writing a row and scheduling one summary', async () => {
        // Owner ruling 2026-11-14 (#3020). This asserted the opposite until
        // then — "suppress rather than defer, and enqueue no summary" — and
        // that was correct while there was nothing to count: a tenantless
        // event writes no `Notification` row, so a 06:00 summary would have
        // woken somebody to tell them about zero things.
        //
        // `PersonPushDeferral` is what changed the answer. The row is the
        // count, so the summary has something to say.
        at(ASLEEP);

        const r = await runPersonPushSend(INPUT);

        // Still sends nothing NOW — the window is about interruption.
        expect(r).toEqual({ attempted: 0, delivered: 0 });
        expect(webPush).not.toHaveBeenCalled();
        expect(apns).not.toHaveBeenCalled();

        // HELD: one row, carrying the subject in pieces so the summary can
        // rebuild a destination rather than replay a stored path.
        expect(deferralsWritten).toHaveLength(1);
        expect(deferralsWritten[0]).toMatchObject({
            recipientUserId: INPUT.recipientUserId,
            nightKey: expect.any(String),
        });

        // ONE summary, scheduled forward, keyed so a second mention of the
        // same night cannot schedule a second.
        const summaries = enqueued.filter((c) => c.name === 'person-push-summary');
        expect(summaries).toHaveLength(1);
        expect(summaries[0]!.options?.jobId)
            .toBe(`person-push-summary/${INPUT.recipientUserId}/${deferralsWritten[0]!.nightKey}`);

        expect(info).toHaveBeenCalledWith(
            'person-push.deferred',
            expect.objectContaining({ reason: 'quiet-hours', nightKey: expect.any(String) }),
        );
    });

    it('a DISABLED preference in ANY farm suppresses', async () => {
        preferenceRows = [{ delivery: 'IMMEDIATE' }, { delivery: 'DISABLED' }];

        const r = await runPersonPushSend(INPUT);

        expect(r).toEqual({ attempted: 0, delivered: 0 });
        expect(apns).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(
            'person-push.suppressed',
            expect.objectContaining({ reason: 'preference-disabled' }),
        );
    });

    it('DAILY_DIGEST suppresses too — the digest IS the delivery', async () => {
        preferenceRows = [{ delivery: 'DAILY_DIGEST' }];
        expect(await runPersonPushSend(INPUT)).toEqual({ attempted: 0, delivered: 0 });
        expect(info).toHaveBeenCalledWith(
            'person-push.suppressed',
            expect.objectContaining({ reason: 'digest-only' }),
        );
    });

    it('NO DEVICES suppresses, and that is checked before quiet hours', async () => {
        // Order matters: a deviceless person inside the window must not be
        // reported as quiet-hours, or an operator reads "the push is coming at
        // 06:00" when it is never coming at all.
        at(ASLEEP);
        subscriptionRows = [];

        await runPersonPushSend(INPUT);

        expect(info).toHaveBeenCalledWith(
            'person-push.suppressed',
            expect.objectContaining({ reason: 'no-devices' }),
        );
    });

    it('the SAME call with devices and no preference DOES send — the control', async () => {
        // Every suppression above is a zero, and a job that always returned
        // zero would satisfy all of them.
        expect(await runPersonPushSend(INPUT)).toEqual({ attempted: 2, delivered: 2 });
    });
});

describe('the device count is deduped per transport identity', () => {
    it('one physical iPhone registered in two farms counts ONCE', async () => {
        // Two rows, same `deviceToken` — which is what one device registered
        // under two farms looks like, because `PushSubscription` is one row
        // per (tenant, user, endpoint).
        //
        // ASSERTED ON THE LOG, and that is the whole point of the log line.
        // The first version of this case asserted `attempted === 1` and
        // `apns` called once, and a mutation that counted ROWS instead of
        // distinct tokens left it GREEN — because each transport is attempted
        // once however many devices it has, so the decision only ever reads
        // zero-ness. The deduped COUNT has exactly one observable
        // consequence, and this is it.
        subscriptionRows = [
            { platform: 'IOS', deviceToken: 'tok-1', endpoint: null },
            { platform: 'IOS', deviceToken: 'tok-1', endpoint: null },
        ];

        const r = await runPersonPushSend(INPUT);

        expect(info).toHaveBeenCalledWith(
            'person-delivery.resolved',
            expect.objectContaining({ devicesIos: 1, rowsRead: 2 }),
        );
        // Both numbers, because `devicesIos: 1` alone is also what ONE row
        // produces — `rowsRead: 2` is what makes it a dedupe rather than a
        // fixture with a single device in it.
        expect(r.attempted).toBe(1);
        expect(apns).toHaveBeenCalledTimes(1);
        expect(webPush).not.toHaveBeenCalled();
    });

    it('a browser registered in two farms counts ONCE too', async () => {
        // The Web Push half: the identity is the ENDPOINT, not the token.
        // Keyed on `id` the dedupe would collapse nothing, because `id` is
        // exactly what differs between the two rows.
        subscriptionRows = [
            { platform: 'WEB', deviceToken: null, endpoint: 'https://push.example/a' },
            { platform: 'WEB', deviceToken: null, endpoint: 'https://push.example/a' },
        ];

        await runPersonPushSend(INPUT);

        expect(info).toHaveBeenCalledWith(
            'person-delivery.resolved',
            expect.objectContaining({ devicesWeb: 1, rowsRead: 2 }),
        );
    });

    it('logs no userId — the decision, not who was messaged', async () => {
        await runPersonPushSend(INPUT);
        const call = info.mock.calls.find((c) => c[0] === 'person-delivery.resolved');
        expect(call).toBeDefined();
        expect(Object.keys(call![1] as object)).not.toContain('userId');
    });

    it('a row with NEITHER identifier is counted by neither transport', async () => {
        // It cannot be sent to, and counting it would make `no-devices`
        // unreachable for a person whose only row is malformed.
        subscriptionRows = [{ platform: 'IOS', deviceToken: null, endpoint: null }];

        await runPersonPushSend(INPUT);

        expect(info).toHaveBeenCalledWith(
            'person-push.suppressed',
            expect.objectContaining({ reason: 'no-devices' }),
        );
    });
});
