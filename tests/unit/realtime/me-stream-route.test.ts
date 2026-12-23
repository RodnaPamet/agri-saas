/**
 * `GET /api/me/stream` — the route's own behaviour (P7.2, #1991).
 *
 * `stream-slots` and `notification-replay` have their own suites; this one
 * covers what only the route decides: which refusals it makes, what the frames
 * look like, and when it closes a live stream.
 *
 * ## Every request aborts in `afterEach`, and that is not hygiene
 *
 * `notifications-stream-flag-gate.test.ts` records the cost of omitting it: an
 * open stream registers a 25s heartbeat `setInterval`, the timer outlived the
 * test, the jest worker never exited, and a CI shard failed by exceeding its
 * 25-minute budget — naming the shard, not the file. This route adds two more
 * intervals (the slot refresh and the session re-check), so the same omission
 * would be three leaks rather than one.
 *
 * ## What is NOT asserted here, and why
 *
 * That a browser treats 204 as "do not reconnect". jsdom implements no
 * `EventSource` (`typeof EventSource === 'undefined'`), so that half is taken
 * from the HTML specification and recorded as such in the route. Asserting it
 * wants an E2E spec in a real browser.
 */
import { NextRequest } from 'next/server';

const isFeatureEnabledMock = jest.fn();
const getUserCtxMock = jest.fn();
const getLegacyCtxMock = jest.fn();
const getTokenMock = jest.fn();
const subscribeMock = jest.fn();
// Typed explicitly. `jest.fn(() => () => {})` infers a ZERO-ARG signature, so
// the spread in the mock factory below and `mock.calls[0][0]` in the
// assertions are both type errors — which CI's Typecheck found and my own cold
// run did not, because that run predated these cases.
const subscribePersonMock = jest.fn<() => void, [unknown]>(() => () => {});
const subscribeChannelActivityMock = jest.fn<() => void, [unknown]>(() => () => {});
const acquireMock = jest.fn();
const replayMock = jest.fn();
const verifySessionMock = jest.fn();
const subscribeListingsMock = jest.fn();
/**
 * The farms the person belongs to — #2085.
 *
 * Read through the unscoped client because `TenantMembership` is the table
 * that answers "which tenants may I see", so scoping that read to one tenant
 * would be circular.
 */
let membershipRows: Array<{ tenantId: string }> = [];
const warn = jest.fn();
const info = jest.fn();

jest.mock('@/lib/feature-flags', () => ({
    __esModule: true,
    isFeatureEnabled: (...a: unknown[]) => isFeatureEnabledMock(...a),
}));
jest.mock('@/app-layer/context', () => ({
    __esModule: true,
    getUserCtx: (...a: unknown[]) => getUserCtxMock(...a),
    getLegacyCtx: (...a: unknown[]) => getLegacyCtxMock(...a),
}));
jest.mock('next-auth/jwt', () => ({
    __esModule: true,
    getToken: (...a: unknown[]) => getTokenMock(...a),
}));
// A PARTIAL mock, and the new export had to be added here deliberately: the
// route gained `subscribeToPersonEvents` (#2809) and every case in this file
// failed with "is not a function" until this line existed. That is the
// barrel-mock trap — a partial mock cannot report that the module grew, so the
// failure arrives as a TypeError in unrelated cases rather than as a missing
// assertion.
jest.mock('@/lib/notifications/notification-bus', () => ({
    __esModule: true,
    subscribeToNotifications: (...a: unknown[]) => subscribeMock(...a),
    // One named parameter, not a spread: the mock is typed `[unknown]`, and a
    // spread of `unknown[]` into it is not assignable — `unknown[]` has no
    // length known to the compiler.
    subscribeToPersonEvents: (sub: unknown) => subscribePersonMock(sub),
    subscribeToChannelActivity: (sub: unknown) => subscribeChannelActivityMock(sub),
    PERSON_SCOPE_SENTINEL: 'person',
}));
jest.mock('@/lib/realtime/stream-slots', () => ({
    __esModule: true,
    acquireStreamSlot: (...a: unknown[]) => acquireMock(...a),
    SLOT_TTL_SECONDS: 120,
    MAX_STREAMS_PER_USER: 3,
}));
jest.mock('@/app-layer/usecases/notification-replay', () => ({
    __esModule: true,
    replayNotificationIdsAfter: (...a: unknown[]) => replayMock(...a),
    REPLAY_LIMIT: 50,
}));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { tenantMembership: { findMany: async () => membershipRows } },
    prisma: { tenantMembership: { findMany: async () => membershipRows } },
}));
jest.mock('@/lib/realtime/listing-broadcast', () => ({
    __esModule: true,
    subscribeToListings: (...a: unknown[]) => subscribeListingsMock(...a),
    LISTING_TICK_ID: 'listings',
}));
jest.mock('@/lib/security/session-tracker', () => ({
    __esModule: true,
    verifyAndTouchSession: (...a: unknown[]) => verifySessionMock(...a),
}));
jest.mock('@/lib/observability/logger', () => ({
    __esModule: true,
    logger: {
        warn: (...a: unknown[]) => warn(...a),
        info: (...a: unknown[]) => info(...a),
        error: jest.fn(),
        debug: jest.fn(),
    },
}));

import { GET } from '@/app/api/me/stream/route';
import { unauthorized } from '@/lib/errors/types';

const SESSION_RECHECK_MS = 5 * 60_000;

const inFlight: AbortController[] = [];
const request = (headers?: Record<string, string>) => {
    const ac = new AbortController();
    inFlight.push(ac);
    return new NextRequest('http://localhost/api/me/stream', {
        method: 'GET',
        signal: ac.signal,
        headers,
    });
};

/** The release function the route handed to `subscribeToNotifications`. */
const releaseSlot = jest.fn();
const unsubscribe = jest.fn();

/** Read whatever is already buffered in the response body, without blocking. */
async function readFrames(res: Response): Promise<string> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let out = '';
    // One read per enqueued chunk. `start` runs synchronously and the frames
    // below are enqueued before this is called, so a bounded loop with a race
    // against an already-resolved promise is enough — and must be bounded, or
    // a stream with nothing left to say would hang the test for ever.
    for (let i = 0; i < 20; i++) {
        const next = await Promise.race([
            reader.read(),
            new Promise<null>((r) => setTimeout(() => r(null), 0)),
        ]);
        if (!next || next.done) break;
        out += decoder.decode(next.value as Uint8Array);
    }
    reader.releaseLock();
    return out;
}

describe('GET /api/me/stream', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        isFeatureEnabledMock.mockResolvedValue(true);
        getUserCtxMock.mockResolvedValue({ requestId: 'r-1', userId: 'u-1', email: 'a@b.c' });
        getLegacyCtxMock.mockResolvedValue({
            requestId: 'r-1',
            userId: 'u-1',
            tenantId: 't-1',
            tenantSlug: 'farm',
        });
        getTokenMock.mockResolvedValue({ userSessionId: 'sess-1' });
        acquireMock.mockResolvedValue({
            ok: true,
            slot: { refresh: jest.fn(async () => {}), release: releaseSlot },
        });
        subscribeMock.mockReturnValue(unsubscribe);
        replayMock.mockResolvedValue([]);
        membershipRows = [{ tenantId: 't-1' }];
        subscribeListingsMock.mockReturnValue(() => {});
        verifySessionMock.mockResolvedValue({ revoked: false, rowId: 'row-1' });
    });

    afterEach(() => {
        for (const ac of inFlight) ac.abort();
        inFlight.length = 0;
        jest.useRealTimers();
    });

    describe('the three refusals, all 204', () => {
        it('204 when realtime is off, with no slot taken and no subscriber', async () => {
            isFeatureEnabledMock.mockResolvedValue(false);

            const res = await GET(request());

            expect(res.status).toBe(204);
            // The load-bearing half. A gate that refuses AFTER subscribing
            // would hold a listener per connection for a disabled channel, and
            // the status alone cannot tell the two apart.
            expect(acquireMock).not.toHaveBeenCalled();
            expect(subscribeMock).not.toHaveBeenCalled();
            // `?? '(absent)'` keeps the negated matcher on a real string: a
            // 204 carries no content-type, and `.not.toMatch(undefined)` both
            // throws and — worse — would pass vacuously over an empty value.
            expect(res.headers.get('content-type') ?? '(absent)').not.toMatch(/event-stream/);
        });

        it('204 when the token carries no session lineage', async () => {
            // A stream that cannot be re-checked would be the one connection
            // that outlives a revocation, so it is refused rather than
            // admitted unverifiable.
            getTokenMock.mockResolvedValue({ sub: 'u-1' });

            const res = await GET(request());

            expect(res.status).toBe(204);
            expect(acquireMock).not.toHaveBeenCalled();
            expect(subscribeMock).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith('sse.no_session_lineage', expect.anything());
        });

        it('204 when the person is at capacity, with no subscriber', async () => {
            acquireMock.mockResolvedValue({ ok: false, reason: 'at-capacity' });

            const res = await GET(request());

            expect(res.status).toBe(204);
            expect(subscribeMock).not.toHaveBeenCalled();
        });
    });

    it('asks for a slot keyed on the PERSON, with no tenant term', async () => {
        // #1991 says "3 streams per user". Passing a tenant here is how that
        // becomes three per MEMBERSHIP — nine for somebody in three farms —
        // which is the defect this route's own path argues against.
        await GET(request());

        expect(acquireMock).toHaveBeenCalledTimes(1);
        expect(acquireMock.mock.calls[0][0]).toBe('u-1');
        expect(acquireMock.mock.calls[0]).toHaveLength(2);
    });

    it('authenticates the PERSON before resolving a tenant', async () => {
        // Order is load-bearing: `getUserCtx` is the only one of the two given
        // the request, so it is the only one that can refuse an API key
        // presented as a person credential. `getLegacyCtx` resolves a session
        // without looking at an Authorization header, so running it first
        // would answer the cookie's user to a request that presented a key.
        const order: string[] = [];
        getUserCtxMock.mockImplementation(async () => {
            order.push('person');
            return { requestId: 'r-1', userId: 'u-1', email: '' };
        });
        getLegacyCtxMock.mockImplementation(async () => {
            order.push('tenant');
            return { requestId: 'r-1', userId: 'u-1', tenantId: 't-1' };
        });

        await GET(request());

        expect(order).toEqual(['person', 'tenant']);
    });

    it('refuses before reading the flag when the person cannot be authenticated', async () => {
        getUserCtxMock.mockRejectedValue(new Error('API_KEY_NOT_PERSON_SCOPED'));

        await expect(GET(request())).rejects.toThrow('API_KEY_NOT_PERSON_SCOPED');
        expect(isFeatureEnabledMock).not.toHaveBeenCalled();
        expect(acquireMock).not.toHaveBeenCalled();
    });

    it('answers a refusal with its own status, and still throws a real fault', async () => {
        getUserCtxMock.mockRejectedValueOnce(unauthorized());
        const res = await GET(request());
        expect(res.status).toBe(401);
        expect((await res.json()).error.code).toBe('UNAUTHORIZED');
        expect(acquireMock).not.toHaveBeenCalled();

        getUserCtxMock.mockRejectedValueOnce(new Error('database is down'));
        await expect(GET(request())).rejects.toThrow('database is down');
    });

    it('resolves the flag against the caller, not globally', async () => {
        // `FeatureFlag.cohorts` composes with `enabled` as AND, so a flag can
        // be on for some people only; passing null would ignore cohorts.
        await GET(request());

        expect(isFeatureEnabledMock).toHaveBeenCalledWith('notifications.sse', 'u-1');
    });

    describe('the open is logged, because nothing else records one (#1999)', () => {
        // P7.10's fourth criterion is "100% of clients reconnect within 20s
        // across real deploys" and assumes reconnects are countable from the
        // container logs. They were not: this route emitted nothing at all on
        // a successful open. Measured on `agrent` over the full 14-day window
        // available on 2026-10-21 — zero `sse.*` entries and zero
        // `component: 'realtime'` entries, with a positive control proving the
        // query finds other messages in the same stream. "Nobody connected"
        // and "connections leave no trace" looked identical.

        it('logs sse.opened with reconnect=false on a cold open', async () => {
            await GET(request());

            const line = info.mock.calls.find((c) => c[0] === 'sse.opened');
            expect(line).toBeDefined();
            expect(line![1]).toMatchObject({ component: 'realtime', reconnect: false });
        });

        it('logs reconnect=true when the client echoed a cursor', async () => {
            // The discriminator the criterion needs. Without it a reconnect is
            // indistinguishable from a tab being opened, and "100% reconnected"
            // cannot be computed from the logs at all.
            await GET(request({ 'last-event-id': 'n-1' }));

            const line = info.mock.calls.find((c) => c[0] === 'sse.opened');
            expect(line![1]).toMatchObject({ reconnect: true });
        });

        it('does NOT log an open for a refused stream', async () => {
            // A 204 is not a stream, and counting one as an open would make
            // every flag-gated deployment look like a reconnect storm.
            isFeatureEnabledMock.mockResolvedValue(false);

            await GET(request({ 'last-event-id': 'n-1' }));

            expect(info.mock.calls.filter((c) => c[0] === 'sse.opened')).toHaveLength(0);
        });

        it('carries no user or tenant id', async () => {
            // The criterion needs counts, not a per-person record of who had a
            // tab open.
            await GET(request());

            const payload = info.mock.calls.find((c) => c[0] === 'sse.opened')![1] as Record<
                string,
                unknown
            >;
            expect(Object.keys(payload).sort()).toEqual(['component', 'farms', 'reconnect']);
        });
    });

    it('streams with the headers that survive the real deployment', async () => {
        const res = await GET(request());

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
        expect(res.headers.get('cache-control')).toMatch(/no-transform/);
        expect(res.headers.get('x-accel-buffering')).toBe('no');
    });

    describe('frames', () => {
        it('emits an id: line, which is what makes replay possible at all', async () => {
            // The whole point of this route over `/api/notifications/stream`.
            // `EventSource` populates `Last-Event-ID` from `id:`, so a stream
            // without one can implement replay perfectly and never be asked.
            const res = await GET(request());
            const send = subscribeMock.mock.calls[0][0].send as (e: { id: string }) => void;

            send({ id: 'notif-42' });
            const body = await readFrames(res);

            expect(body).toMatch(/^id: notif-42$/m);
            expect(body).toMatch(
                /^data: \{"kind":"notification","id":"notif-42","tenantId":"t-1"\}$/m,
            );
            // `id:` BEFORE `data:` — a client that saw data first would
            // dispatch the event before the id was associated with it.
            expect(body.indexOf('id: notif-42')).toBeLessThan(body.indexOf('data:'));
        });
    });

    describe('replay', () => {
        it('replays nothing when the client sends no cursor', async () => {
            await GET(request());

            expect(replayMock).not.toHaveBeenCalled();
        });

        it('replays after the cursor the client echoed back', async () => {
            replayMock.mockResolvedValue([
                { id: 'old-1', tenantId: 't-1' },
                { id: 'old-2', tenantId: 't-1' },
            ]);

            const res = await GET(request({ 'last-event-id': 'cursor-1' }));
            // The replay is deliberately not awaited by the route, so let the
            // microtask queue drain before reading.
            await Promise.resolve();
            await Promise.resolve();
            const body = await readFrames(res);

            expect(replayMock).toHaveBeenCalledWith(
                expect.objectContaining({ tenantId: 't-1', userId: 'u-1' }),
                'cursor-1',
                ['t-1'],
            );
            expect(body).toMatch(/id: old-1/);
            expect(body).toMatch(/id: old-2/);
        });

        it('a live event that arrives mid-replay is sent AFTER the replayed ids', async () => {
            // The ordering property, and it needed the implementation to
            // change to be true. Starting the replay before `subscribe` does
            // not order anything: `subscribe` is synchronous, so the bus
            // subscription is live while the replay query is still in flight.
            //
            // The consequence is not untidiness. `EventSource` remembers the
            // LAST id it saw as `Last-Event-ID`, so a client whose newest
            // frame is an old replayed id carries a cursor that has moved
            // BACKWARDS, and its next reconnect replays from there again.
            let resolveReplay: (ids: Array<{ id: string; tenantId: string }>) => void = () => {};
            replayMock.mockReturnValue(
                new Promise<Array<{ id: string; tenantId: string }>>((r) => {
                    resolveReplay = r;
                }),
            );

            const res = await GET(request({ 'last-event-id': 'cursor-1' }));
            const send = subscribeMock.mock.calls[0][0].send as (e: { id: string }) => void;

            // Live, while the replay query has not come back yet.
            send({ id: 'live-1' });
            resolveReplay([
                { id: 'old-1', tenantId: 't-1' },
                { id: 'old-2', tenantId: 't-1' },
            ]);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            const body = await readFrames(res);
            expect(body).toMatch(/id: old-1/);
            expect(body).toMatch(/id: live-1/);
            expect(body.indexOf('id: old-1')).toBeLessThan(body.indexOf('id: live-1'));
            expect(body.indexOf('id: old-2')).toBeLessThan(body.indexOf('id: live-1'));
        });

        it('flushes buffered live events even when the replay FAILS', async () => {
            // Otherwise a failed backfill would also swallow every event that
            // arrived while it was failing — a client would be live, silent,
            // and have no way to know it had missed anything.
            let rejectReplay: (e: Error) => void = () => {};
            replayMock.mockReturnValue(
                new Promise<Array<{ id: string; tenantId: string }>>((_r, j) => {
                    rejectReplay = j;
                }),
            );

            const res = await GET(request({ 'last-event-id': 'cursor-1' }));
            const send = subscribeMock.mock.calls[0][0].send as (e: { id: string }) => void;

            send({ id: 'live-1' });
            rejectReplay(new Error('db down'));
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(await readFrames(res)).toMatch(/id: live-1/);
        });

        it('does NOT buffer when there is no cursor to replay', async () => {
            // The control: with no `Last-Event-ID` there is no replay to wait
            // for, so a live event must go out immediately rather than sitting
            // in a buffer nothing will ever flush.
            const res = await GET(request());
            const send = subscribeMock.mock.calls[0][0].send as (e: { id: string }) => void;

            send({ id: 'live-1' });

            expect(await readFrames(res)).toMatch(/id: live-1/);
        });

        it('a failed replay does not stop the live subscription', async () => {
            // The ids are a hint either way: a client that receives none
            // refetches, which is what it does on a cold open. Losing the live
            // subscription because a backfill query failed would be the
            // expensive half of the same reconnect.
            replayMock.mockRejectedValue(new Error('db down'));

            await GET(request({ 'last-event-id': 'cursor-1' }));
            await Promise.resolve();
            await Promise.resolve();

            expect(subscribeMock).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledWith('sse.replay_failed', expect.anything());
        });
    });

    describe('the 5-minute session re-check', () => {
        it('closes the stream when the session has been revoked', async () => {
            jest.useFakeTimers();
            verifySessionMock.mockResolvedValue({ revoked: true, rowId: 'row-1' });

            const res = await GET(request());
            expect(unsubscribe).not.toHaveBeenCalled();

            await jest.advanceTimersByTimeAsync(SESSION_RECHECK_MS);

            expect(verifySessionMock).toHaveBeenCalledWith('sess-1');
            // Releasing is observable through the subscription's teardown; the
            // interval handles inside the closure are not, and the same
            // releaser clears both.
            expect(unsubscribe).toHaveBeenCalledTimes(1);
            expect(releaseSlot).toHaveBeenCalledTimes(1);
            expect(info).toHaveBeenCalledWith('sse.session_revoked', expect.anything());
            void res;
        });

        it('does NOT close a legacy session whose row is missing', async () => {
            // `verifyAndTouchSession` reports a missing row as NOT revoked, on
            // purpose, "so we don't lock legacy users out" — a token minted
            // before session tracking shipped has no row. Treating that as a
            // revocation here would close the streams of exactly those people,
            // turning a documented leniency into a per-connection lockout.
            jest.useFakeTimers();
            verifySessionMock.mockResolvedValue({ revoked: false, rowId: null });

            await GET(request());
            await jest.advanceTimersByTimeAsync(SESSION_RECHECK_MS);

            expect(verifySessionMock).toHaveBeenCalled();
            expect(unsubscribe).not.toHaveBeenCalled();
        });

        it('does NOT close the stream when the re-check itself fails', async () => {
            // A database briefly unreachable is not a revocation, and closing
            // on it would turn a blip into every client reconnecting at once.
            jest.useFakeTimers();
            verifySessionMock.mockRejectedValue(new Error('timeout'));

            await GET(request());
            await jest.advanceTimersByTimeAsync(SESSION_RECHECK_MS);

            expect(unsubscribe).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith('sse.session_recheck_failed', expect.anything());
        });

        it('has not re-checked before its period elapses', async () => {
            // The control for the three cases above: each advances time by one
            // period, and all of them would read identically if the interval
            // fired immediately.
            jest.useFakeTimers();

            await GET(request());
            await jest.advanceTimersByTimeAsync(SESSION_RECHECK_MS - 1);

            expect(verifySessionMock).not.toHaveBeenCalled();
        });
    });

    it('gives the slot back when the stream is cancelled', async () => {
        // The consumer that closes the response without aborting the request —
        // the path whose absence was leak 1 in #1991.
        const res = await GET(request());

        await res.body!.cancel();

        expect(unsubscribe).toHaveBeenCalledTimes(1);
        expect(releaseSlot).toHaveBeenCalledTimes(1);
    });

    it('subscribes the active tenant and the calling person', async () => {
        await GET(request());

        expect(subscribeMock).toHaveBeenCalledTimes(1);
        expect(subscribeMock.mock.calls[0][0]).toMatchObject({
            tenantId: 't-1',
            userId: 'u-1',
        });
    });

    describe('the PERSON channel — a third address (#2809)', () => {
        it('subscribes ONCE, with no tenant term', async () => {
            await GET(request());

            // Once, not once per farm: a direct message has no tenant, so
            // there is no (farm, person) pair to subscribe with. Publishing to
            // every farm instead would deliver nothing to a person with no
            // farm and three copies to a person in three.
            expect(subscribePersonMock).toHaveBeenCalledTimes(1);
            const arg = subscribePersonMock.mock.calls[0][0] as Record<string, unknown>;
            // 'u-1' is the id the suite's default ctx mock resolves.
            expect(arg.userId).toBe('u-1');
            // No tenant term at all — not even the sentinel. The sentinel
            // belongs in the FRAME, which the contract requires to carry
            // `tenantId` on every kind; the SUBSCRIPTION is keyed on the
            // person alone.
            expect(arg).not.toHaveProperty('tenantId');
        });

        it('releases it on disconnect, alongside the farm subscriptions', async () => {
            const release = jest.fn();
            subscribePersonMock.mockReturnValueOnce(release);

            const res = await GET(request());
            await res.body?.cancel();

            // The leak P7.10's "10k connect/abort cycles leave 0 subscribers"
            // criterion exists to catch. A third subscription that nothing
            // released would reintroduce it on the one channel per person.
            expect(release).toHaveBeenCalled();
        });
    });

    describe('the CHANNEL-ACTIVITY channel — a fourth address (#2987)', () => {
        it('subscribes ONCE, with no tenant term', async () => {
            await GET(request());

            // A channel post has no farm either — P9.1's five tables carry no
            // `tenantId`, because a crop channel spans every farm growing that
            // crop — so this is keyed on the person alone, exactly like the DM
            // address above.
            expect(subscribeChannelActivityMock).toHaveBeenCalledTimes(1);
            const arg = subscribeChannelActivityMock.mock.calls[0][0] as Record<string, unknown>;
            expect(arg.userId).toBe('u-1');
            expect(arg).not.toHaveProperty('tenantId');
        });

        it('is a SEPARATE subscription from the DM address', async () => {
            // The assertion that would fail if somebody "simplified" the two
            // into one: they become DIFFERENT SSE frame kinds, so sharing a
            // subscription would deliver a channel id labelled `dm` and a
            // client would try to open a conversation that does not exist.
            await GET(request());

            expect(subscribePersonMock).toHaveBeenCalledTimes(1);
            expect(subscribeChannelActivityMock).toHaveBeenCalledTimes(1);
            expect(subscribeChannelActivityMock.mock.calls[0][0])
                .not.toBe(subscribePersonMock.mock.calls[0][0]);
        });

        it('emits a frame of kind `channel`, with the channel id', async () => {
            // THE client contract, and nothing asserted it on the first draft:
            // labelling this frame `dm` left all 52 cases green (measured), and
            // a phone receiving a CHANNEL id on a `dm` frame would try to open
            // a conversation that does not exist.
            const res = await GET(request());
            const sub = subscribeChannelActivityMock.mock.calls[0][0] as {
                send: (e: { id: string }) => void;
            };

            sub.send({ id: 'chan-7' });
            const body = await readFrames(res);

            expect(body).toMatch(/"kind":"channel"/);
            expect(body).toMatch(/"id":"chan-7"/);
            // The sentinel, because the contract requires `tenantId` on every
            // kind and a channel has no farm. Never a filter.
            expect(body).toMatch(/"tenantId":"person"/);
            // And it is NOT a dm frame — the half that fails on a copy-paste.
            expect(body).not.toMatch(/"kind":"dm"/);
        });

        it('carries NO id: line, so the replay cursor does not move', async () => {
            // Same reason as the listing frame: `id:` is the replay cursor and
            // replay reads the `Notification` table, so a channel event that
            // advanced it would point `Last-Event-ID` at a row that does not
            // exist and the next reconnect would replay nothing.
            const res = await GET(request());
            const sub = subscribeChannelActivityMock.mock.calls[0][0] as {
                send: (e: { id: string }) => void;
            };

            sub.send({ id: 'chan-7' });
            const body = await readFrames(res);

            expect(body).toMatch(/"kind":"channel"/);
            expect(body).not.toMatch(/^id: chan-7$/m);
        });

        it('releases it on disconnect, alongside the other subscriptions', async () => {
            const release = jest.fn();
            subscribeChannelActivityMock.mockReturnValueOnce(release);

            const res = await GET(request());
            await res.body?.cancel();

            // A FOURTH subscription that nothing released would reintroduce
            // P7.10's leak on one channel per person.
            expect(release).toHaveBeenCalled();
        });
    });

    describe('every farm on one connection — #2085', () => {
        it('subscribes once per farm the person belongs to', async () => {
            // The point of the change. Delivery was scoped to the active farm
            // because a bare id gave a client no way to tell which farm a row
            // came from; the frame now carries `tenantId`, so one connection
            // can carry them all.
            membershipRows = [{ tenantId: 't-1' }, { tenantId: 't-2' }, { tenantId: 't-3' }];

            await GET(request());

            expect(subscribeMock).toHaveBeenCalledTimes(3);
            const tenants = subscribeMock.mock.calls.map((c) => c[0].tenantId);
            expect(new Set(tenants)).toEqual(new Set(['t-1', 't-2', 't-3']));
        });

        it('puts the ACTIVE farm first, which is what makes replay cheap', async () => {
            // The cursor is resolved per farm until found, and the farm a
            // client was last looking at is overwhelmingly where its last
            // event came from — so the common case costs one query, not N.
            membershipRows = [{ tenantId: 't-3' }, { tenantId: 't-1' }, { tenantId: 't-2' }];

            await GET(request({ 'last-event-id': 'cursor-1' }));

            expect(replayMock.mock.calls[0][2][0]).toBe('t-1');
        });

        it('lists each farm ONCE, even though the active one is also a membership', async () => {
            // The active tenant is prepended and is normally also in the
            // membership rows, so without the filter it would be subscribed
            // to twice — two bus subscriptions on one channel, and every
            // event delivered to the client twice.
            membershipRows = [{ tenantId: 't-1' }, { tenantId: 't-2' }];

            await GET(request());

            const tenants = subscribeMock.mock.calls.map((c) => c[0].tenantId);
            expect(tenants).toEqual(['t-1', 't-2']);
            expect(tenants).toHaveLength(new Set(tenants).size);
        });

        it('names the farm in every live frame', async () => {
            membershipRows = [{ tenantId: 't-1' }, { tenantId: 't-2' }];

            const res = await GET(request());
            // The second subscription is the second farm's.
            const sendForT2 = subscribeMock.mock.calls[1][0].send as (e: { id: string }) => void;
            sendForT2({ id: 'notif-from-t2' });
            const body = await readFrames(res);

            expect(body).toMatch(/"kind":"notification"/);
            expect(body).toMatch(/"id":"notif-from-t2"/);
            // The farm it came from, not the active one — which is the whole
            // reason a client can act on it.
            expect(body).toMatch(/"tenantId":"t-2"/);
        });

        it('releases EVERY farm subscription on cancel', async () => {
            // Three subscriptions and one releaser. Releasing only the first
            // would leak two per connection, which is the leak #1984 fixed in
            // the single-farm case.
            membershipRows = [{ tenantId: 't-1' }, { tenantId: 't-2' }, { tenantId: 't-3' }];
            const un1 = jest.fn();
            const un2 = jest.fn();
            const un3 = jest.fn();
            subscribeMock
                .mockReturnValueOnce(un1)
                .mockReturnValueOnce(un2)
                .mockReturnValueOnce(un3);

            const res = await GET(request());
            await res.body!.cancel();

            expect(un1).toHaveBeenCalledTimes(1);
            expect(un2).toHaveBeenCalledTimes(1);
            expect(un3).toHaveBeenCalledTimes(1);
        });

        it('still works for somebody with exactly one farm — the control', async () => {
            membershipRows = [{ tenantId: 't-1' }];

            await GET(request());

            expect(subscribeMock).toHaveBeenCalledTimes(1);
            expect(subscribeMock.mock.calls[0][0].tenantId).toBe('t-1');
        });
    });

    describe('the market tick — #2123', () => {
        it('subscribes ONCE globally, not once per farm', () => {
            // `listActiveListings` browses across all tenants, so a listing is
            // interesting to every connected client and there is no (farm,
            // person) pair to address. Per-farm would also mean a browsing
            // client in a farm with no listings never hears about the market.
            membershipRows = [{ tenantId: 't-1' }, { tenantId: 't-2' }, { tenantId: 't-3' }];

            return GET(request()).then(() => {
                expect(subscribeListingsMock).toHaveBeenCalledTimes(1);
            });
        });

        it('emits a listing frame with the sentinel id and tenant', async () => {
            const res = await GET(request());
            const tick = subscribeListingsMock.mock.calls[0][0] as () => void;

            tick();
            const body = await readFrames(res);

            expect(body).toMatch(/"kind":"listing"/);
            expect(body).toMatch(/"id":"listings"/);
            expect(body).toMatch(/"tenantId":"listings"/);
        });

        it('a listing frame carries NO id: line, so the cursor does not move', async () => {
            // `id:` is the replay cursor and replay reads the `Notification`
            // table. A tick that advanced it would point `Last-Event-ID` at a
            // row that does not exist, and the next reconnect would replay
            // nothing.
            const res = await GET(request());
            const tick = subscribeListingsMock.mock.calls[0][0] as () => void;

            tick();
            const body = await readFrames(res);

            expect(body).toMatch(/"kind":"listing"/);
            expect(body).not.toMatch(/^id: listings$/m);
        });

        it('releases the market subscription on cancel', async () => {
            const releaseListings = jest.fn();
            subscribeListingsMock.mockReturnValue(releaseListings);

            const res = await GET(request());
            await res.body!.cancel();

            expect(releaseListings).toHaveBeenCalledTimes(1);
        });
    });
});
