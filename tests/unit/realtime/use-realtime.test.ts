/**
 * @jest-environment jsdom
 */
/**
 * The shared `EventSource` — P7.6 (#1995).
 *
 * The property that matters is the one the issue names: **one connection per
 * browser**. The bell held its own, and live Борса adding a second would mean
 * two per tab against a cap of three per person — so two tabs would exhaust
 * somebody's budget. Several cases below count constructions rather than
 * assert behaviour, because the count IS the requirement.
 *
 * jsdom has no `EventSource`, so one is installed here. That is a real
 * limitation and worth naming: what these cases exercise is the hook's
 * refcounting, routing and state publication, not a browser's reconnect
 * behaviour. The reconnect contract (a non-200 fails permanently, a dropped
 * socket retries) is spec-derived and belongs in an E2E spec — P7.9 (#1998).
 */
import { renderHook, act } from '@testing-library/react';

import {
    useRealtime,
    _resetRealtimeForTesting,
    _unroutedFrameCountForTesting,
} from '@/lib/realtime/use-realtime';
import type { StreamFrame } from '@/lib/realtime/stream-frame';

/** Every EventSource the hook constructed this test. */
let constructed: FakeEventSource[] = [];

class FakeEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((e: MessageEvent<string>) => void) | null = null;
    readyState = FakeEventSource.CONNECTING;
    closed = false;

    constructor(
        readonly url: string,
        readonly init?: { withCredentials?: boolean },
    ) {
        constructed.push(this);
    }

    close() {
        this.closed = true;
        this.readyState = FakeEventSource.CLOSED;
    }

    /** Drive a frame in, as the server would. */
    emit(frame: StreamFrame | string) {
        const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
        this.onmessage?.({ data } as MessageEvent<string>);
    }
}

beforeEach(() => {
    constructed = [];
    _resetRealtimeForTesting();
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
});

afterEach(() => {
    _resetRealtimeForTesting();
    delete (globalThis as { EventSource?: unknown }).EventSource;
});

const notification = (id: string, tenantId = 't-1'): StreamFrame => ({
    kind: 'notification',
    id,
    tenantId,
});

describe('one connection per browser', () => {
    it('opens exactly one for several subscribers', () => {
        const bell = jest.fn();
        const borsa = jest.fn();

        renderHook(() => useRealtime('notification', bell));
        renderHook(() => useRealtime('listing', borsa));

        // The requirement, counted. Two connections here is what exhausts a
        // person's three-stream budget from two tabs.
        expect(constructed).toHaveLength(1);
        expect(constructed[0].url).toBe('/api/me/stream');
        expect(constructed[0].init?.withCredentials).toBe(true);
    });

    it('opens one even for two subscribers to the SAME kind', () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        renderHook(() => useRealtime('notification', jest.fn()));

        expect(constructed).toHaveLength(1);
    });

    it('closes it when the LAST subscriber leaves, not the first', () => {
        const a = renderHook(() => useRealtime('notification', jest.fn()));
        const b = renderHook(() => useRealtime('listing', jest.fn()));

        a.unmount();
        expect(constructed[0].closed).toBe(false);

        b.unmount();
        expect(constructed[0].closed).toBe(true);
    });

    it('opens a FRESH one after the last subscriber left and a new one arrives', () => {
        // A page that unmounts everything and remounts must get a working
        // stream, not a closed one — which is what reusing the cached
        // reference would give it.
        const a = renderHook(() => useRealtime('notification', jest.fn()));
        a.unmount();

        renderHook(() => useRealtime('notification', jest.fn()));

        expect(constructed).toHaveLength(2);
        expect(constructed[1].closed).toBe(false);
    });
});

describe('routing by kind', () => {
    it('delivers a frame only to its own kind', () => {
        const bell = jest.fn();
        const borsa = jest.fn();
        renderHook(() => useRealtime('notification', bell));
        renderHook(() => useRealtime('listing', borsa));

        act(() => constructed[0].emit(notification('n-1')));

        expect(bell).toHaveBeenCalledWith(notification('n-1'));
        // The whole reason the frame carries a kind: without it the bell
        // refetches notifications for a listing event and Борса refetches
        // listings for a notification.
        expect(borsa).not.toHaveBeenCalled();
    });

    it('delivers to EVERY subscriber of a kind', () => {
        const one = jest.fn();
        const two = jest.fn();
        renderHook(() => useRealtime('notification', one));
        renderHook(() => useRealtime('notification', two));

        act(() => constructed[0].emit(notification('n-1')));

        expect(one).toHaveBeenCalledTimes(1);
        expect(two).toHaveBeenCalledTimes(1);
    });

    it('passes the tenantId through, so a consumer can filter', () => {
        const bell = jest.fn();
        renderHook(() => useRealtime('notification', bell));

        act(() => constructed[0].emit(notification('n-1', 't-9')));

        expect(bell.mock.calls[0][0]).toMatchObject({ tenantId: 't-9' });
    });

    it('counts a kind nobody consumes rather than dropping it silently', () => {
        // Expected during a rollout: `listing` frames arrive before anything
        // subscribes to them. An unrecognised kind is the case worth seeing,
        // and silence is what makes it invisible.
        renderHook(() => useRealtime('notification', jest.fn()));
        const before = _unroutedFrameCountForTesting();

        // The sentinel, not a listing id and a tenant id. That shape was a
        // frame the server cannot produce: every tick carries
        // `LISTING_TICK_ID` in BOTH fields because the tick is coalesced
        // across farms. A fixture modelling a per-listing frame is a fixture
        // a consumer can be written against and still be wrong on the wire —
        // which is exactly what happened to a reader of the old contract
        // docblock (#2168).
        act(() => constructed[0].emit({ kind: 'listing', id: 'listings', tenantId: 'listings' }));

        expect(_unroutedFrameCountForTesting()).toBe(before + 1);
    });

    it('survives a frame that is not JSON', () => {
        // A throw here would take down the handler for every SUBSEQUENT
        // frame, so one malformed line would silence the stream for the life
        // of the connection.
        const bell = jest.fn();
        renderHook(() => useRealtime('notification', bell));

        act(() => constructed[0].emit('not json at all'));
        act(() => constructed[0].emit(notification('n-1')));

        expect(bell).toHaveBeenCalledTimes(1);
        expect(bell).toHaveBeenCalledWith(notification('n-1'));
    });

    it('stops delivering to a subscriber that unmounted', () => {
        const gone = jest.fn();
        const stays = jest.fn();
        const a = renderHook(() => useRealtime('notification', gone));
        renderHook(() => useRealtime('notification', stays));

        a.unmount();
        act(() => constructed[0].emit(notification('n-1')));

        expect(gone).not.toHaveBeenCalled();
        expect(stays).toHaveBeenCalledTimes(1);
    });
});

describe('connection state', () => {
    it('starts idle and opens on the server’s first byte', () => {
        const { result } = renderHook(() => useRealtime('notification', jest.fn()));

        expect(result.current).toBe('idle');
        act(() => constructed[0].onopen?.());
        expect(result.current).toBe('open');
    });

    it('reports error, and does NOT close the connection', () => {
        // `readyState` tells a permanent failure from a retry for free, and
        // closing by hand throws away the automatic reconnect that is most of
        // the reason this is SSE.
        const { result } = renderHook(() => useRealtime('notification', jest.fn()));

        act(() => constructed[0].onerror?.());

        expect(result.current).toBe('error');
        expect(constructed[0].closed).toBe(false);
    });

    it('a subscriber mounting onto an ALREADY-OPEN connection sees open', () => {
        // The dead-branch shape #1983 fixed in the bell: it read a health flag
        // in the same tick it constructed the EventSource, so `onopen` could
        // not have fired and the throttled branch was unreachable. A late
        // subscriber must adopt the current state, not wait for the next
        // transition that may never come.
        renderHook(() => useRealtime('notification', jest.fn()));
        act(() => constructed[0].onopen?.());

        const late = renderHook(() => useRealtime('listing', jest.fn()));

        expect(late.result.current).toBe('open');
    });

    it('tells every subscriber about a transition', () => {
        const a = renderHook(() => useRealtime('notification', jest.fn()));
        const b = renderHook(() => useRealtime('listing', jest.fn()));

        act(() => constructed[0].onopen?.());

        expect(a.result.current).toBe('open');
        expect(b.result.current).toBe('open');
    });
});

describe('a source the browser has given up on', () => {
    /** What the plain status request is answered; null is no answer at all. */
    let status: number | null = 200;
    const asked = jest.fn(async () => {
        if (status === null) throw new TypeError('offline');
        return { status } as Response;
    });
    const realFetch = globalThis.fetch;
    let hidden = false;
    beforeEach(() => {
        jest.useFakeTimers();
        status = 200;
        hidden = false;
        asked.mockClear();
        globalThis.fetch = asked as unknown as typeof fetch;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    });
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        globalThis.fetch = realFetch;
        delete (document as { hidden?: boolean }).hidden;
    });

    const last = () => constructed[constructed.length - 1];
    /** What a non-200 does to a real `EventSource`. */
    const fail = (s: FakeEventSource) =>
        act(() => {
            s.readyState = FakeEventSource.CLOSED;
            s.onerror?.();
        });
    const succeed = (s: FakeEventSource) =>
        act(() => {
            s.readyState = FakeEventSource.OPEN;
            s.onopen?.();
        });
    const pass = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
    const setHidden = (next: boolean) =>
        act(async () => {
            hidden = next;
            document.dispatchEvent(new Event('visibilitychange'));
            await jest.advanceTimersByTimeAsync(0);
        });
    const online = () =>
        act(async () => {
            window.dispatchEvent(new Event('online'));
            await jest.advanceTimersByTimeAsync(0);
        });
    /** Sources built once the quick tries are spent: the first one and sixteen more. */
    const SPENT = 17;
    /** Fail the first connection and every quick try. */
    const exhaustQuickTries = async () => {
        for (let i = 1; i < SPENT; i++) {
            fail(last());
            await pass(15_000);
        }
        expect(constructed).toHaveLength(SPENT);
        fail(last());
    };
    /** Leaves the next status question unanswered until the returned function is called. */
    const holdNextAnswer = () => {
        let settle: (status: number | null) => void = () => {};
        asked.mockImplementationOnce(
            () =>
                new Promise<Response>((resolve, reject) => {
                    settle = (code) =>
                        code === null ? reject(new TypeError('offline')) : resolve({ status: code } as Response);
                }),
        );
        return (code: number | null) => act(async () => settle(code));
    };

    it('is replaced, and the subscriber gets frames from the new one', async () => {
        const bell = jest.fn();
        const { result } = renderHook(() => useRealtime('notification', bell));

        fail(constructed[0]);
        expect(constructed).toHaveLength(1);
        await pass(3_000);
        expect(constructed).toHaveLength(2);

        succeed(constructed[1]);
        expect(result.current).toBe('open');
        act(() => constructed[1].emit(notification('n-1')));
        expect(bell).toHaveBeenCalledTimes(1);
        expect(bell).toHaveBeenCalledWith(notification('n-1'));
    });

    it('waits longer each time up to 15 seconds, and starts over once it opens', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0.999_999);
        renderHook(() => useRealtime('notification', jest.fn()));
        const longest = async () => {
            const before = constructed.length;
            fail(last());
            let waited = 0;
            while (constructed.length === before && waited < 60_000) {
                await pass(500);
                waited += 500;
            }
            return waited;
        };
        const waits: number[] = [];
        for (let i = 0; i < 16; i++) waits.push(await longest());
        expect(waits).toEqual([3_000, 6_000, 12_000, ...Array<number>(13).fill(15_000)]);

        succeed(last());
        expect(await longest()).toBe(3_000);
        // A direct reconnect each time: asking first would open every stream twice.
        expect(asked).not.toHaveBeenCalled();
    });

    it('slows to about once a minute after sixteen quick tries, as for a deliberate 204', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        status = 204;
        await exhaustQuickTries();

        await pass(29_000);
        expect(asked).not.toHaveBeenCalled();
        await pass(3_600_000);
        expect(asked.mock.calls.length).toBeGreaterThan(55);
        expect(asked.mock.calls.length).toBeLessThan(125);
        // The question is a plain request: no stream is opened on a refusal.
        expect(constructed).toHaveLength(SPENT);
    });

    it.each([401, 403])('asks only every few minutes once the answer is %i, and recovers', async (refused) => {
        renderHook(() => useRealtime('notification', jest.fn()));
        status = refused;
        await exhaustQuickTries();
        await pass(60_000);
        expect(asked).toHaveBeenCalledTimes(1);
        await pass(3_600_000);
        expect(asked.mock.calls.length).toBeGreaterThan(10);
        expect(asked.mock.calls.length).toBeLessThan(28);
        expect(constructed).toHaveLength(SPENT);

        status = 200;
        await pass(300_000);
        expect(constructed).toHaveLength(SPENT + 1);
    });

    it.each([502, 204, null])('keeps asking through %p, and reopens when the answer is 200', async (down) => {
        renderHook(() => useRealtime('notification', jest.fn()));
        status = down;
        await exhaustQuickTries();
        await pass(300_000);
        expect(asked.mock.calls.length).toBeGreaterThan(3);
        expect(constructed).toHaveLength(SPENT);
        status = 200;
        await pass(60_000);
        expect(constructed).toHaveLength(SPENT + 1);
    });

    it('waits while the page is hidden, and reopens at once when it is shown', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        // Hidden with a retry already pending, then for a long time.
        fail(constructed[0]);
        await setHidden(true);
        await pass(600_000);
        expect(constructed).toHaveLength(1);
        await setHidden(false);
        expect(constructed).toHaveLength(2);

        // Failing while hidden schedules nothing either.
        await setHidden(true);
        fail(constructed[1]);
        await pass(600_000);
        expect(constructed).toHaveLength(2);
        expect(asked).not.toHaveBeenCalled();
    });

    it('reopens at once when the network comes back, and drops the pending retry', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        fail(constructed[0]);
        await online();
        expect(constructed).toHaveLength(2);
        succeed(constructed[1]);
        await pass(120_000);
        expect(constructed).toHaveLength(2);
    });

    it('never opens a second stream beside one that is open or opening', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        for (const state of [FakeEventSource.CONNECTING, FakeEventSource.OPEN]) {
            constructed[0].readyState = state;
            await online();
            await setHidden(true);
            await setHidden(false);
        }
        expect(constructed).toHaveLength(1);
    });

    it('asks once, not twice, when woken while a question is out', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        await exhaustQuickTries();
        const answer = holdNextAnswer();
        await online();
        await online();
        expect(asked).toHaveBeenCalledTimes(1);
        await answer(200);
        expect(constructed).toHaveLength(SPENT + 1);
        expect(asked).toHaveBeenCalledTimes(1);
    });

    it('uses a 200 that arrives just after the page was hidden', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        await exhaustQuickTries();
        const answer = holdNextAnswer();
        await online();
        await setHidden(true);
        await answer(200);
        expect(constructed).toHaveLength(SPENT + 1);
    });

    it('asks again at once when the network came back during a question that then failed', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        await exhaustQuickTries();
        const answer = holdNextAnswer();
        await online();
        await online();
        await answer(null);
        expect(asked).toHaveBeenCalledTimes(2);
        expect(constructed).toHaveLength(SPENT + 1);
    });

    it('asks at once when shown, if the network came back while the page was hidden', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        status = null;
        await exhaustQuickTries();
        await online();
        expect(asked).toHaveBeenCalledTimes(1);
        await setHidden(true);
        await online();
        expect(asked).toHaveBeenCalledTimes(1);
        status = 200;
        await setHidden(false);
        expect(constructed).toHaveLength(SPENT + 1);
    });

    it('returns to the once-a-minute pace when a 200 follows a 403', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        status = 403;
        await exhaustQuickTries();
        await pass(60_000);
        status = 200;
        await online();
        expect(constructed).toHaveLength(SPENT + 1);
        // The session is fine, but the open itself met a 502.
        fail(last());
        await pass(60_000);
        expect(constructed).toHaveLength(SPENT + 2);
    });

    it('switching tabs does not hammer a server that keeps refusing', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        status = 204;
        await exhaustQuickTries();
        for (let i = 0; i < 60; i++) {
            await setHidden(true);
            await setHidden(false);
            await pass(1_000);
        }
        expect(asked.mock.calls.length).toBeGreaterThan(1);
        expect(asked.mock.calls.length).toBeLessThanOrEqual(5);
        // The last switch must not have left the tab with nothing scheduled.
        asked.mockClear();
        await pass(60_000);
        expect(asked).toHaveBeenCalled();
    });

    it('tells a consumer when the first open comes after a failure, since frames were missed', async () => {
        const reopened = jest.fn();
        renderHook(() => useRealtime('listing', jest.fn(), reopened));
        fail(constructed[0]);
        await pass(3_000);
        succeed(constructed[1]);
        expect(reopened).toHaveBeenCalledTimes(1);
    });

    it('tells a consumer about a reopen, and not about an open with no failure before it', async () => {
        const reopened = jest.fn();
        renderHook(() => useRealtime('listing', jest.fn(), reopened));
        succeed(constructed[0]);
        expect(reopened).not.toHaveBeenCalled();

        fail(constructed[0]);
        await pass(3_000);
        expect(reopened).not.toHaveBeenCalled();
        succeed(constructed[1]);
        expect(reopened).toHaveBeenCalledTimes(1);

        // The browser's own reconnect leaves the same gap.
        act(() => {
            constructed[1].readyState = FakeEventSource.CONNECTING;
            constructed[1].onerror?.();
        });
        succeed(constructed[1]);
        expect(reopened).toHaveBeenCalledTimes(2);
        expect(constructed).toHaveLength(2);
    });

    it('leaves no timer and no page listener after the last subscriber left', async () => {
        const added = [jest.spyOn(window, 'addEventListener'), jest.spyOn(document, 'addEventListener')];
        const removed = [jest.spyOn(window, 'removeEventListener'), jest.spyOn(document, 'removeEventListener')];
        const { unmount } = renderHook(() => useRealtime('notification', jest.fn()));
        fail(constructed[0]);
        unmount();

        const wakes = (spies: jest.SpyInstance[]) =>
            spies.flatMap((spy) => spy.mock.calls.filter(([type]) => type === 'online' || type === 'visibilitychange'));
        expect(wakes(added)).toHaveLength(2);
        expect(wakes(removed)).toEqual(wakes(added));
        await online();
        await pass(120_000);
        expect(jest.getTimerCount()).toBe(0);
        expect(constructed).toHaveLength(1);
    });

    it('leaves a source that is still CONNECTING to the browser', async () => {
        renderHook(() => useRealtime('notification', jest.fn()));
        act(() => constructed[0].onerror?.());
        await pass(120_000);
        expect(constructed).toHaveLength(1);
    });

    it('spreads the tabs a deploy closed at the same moment', () => {
        // One tab at a time against the same clock: each run is one browser
        // whose stream ends at 0, with the server away until `outage`.
        let seed = 1;
        jest.spyOn(Math, 'random').mockImplementation(() => {
            seed = (seed * 48_271) % 2_147_483_647;
            return seed / 2_147_483_647;
        });
        const TABS = 200;
        const reconnectTimes = (outage: number) => {
            const times: number[] = [];
            for (let tab = 0; tab < TABS; tab++) {
                constructed = [];
                const { unmount } = renderHook(() => useRealtime('notification', jest.fn()));
                const start = Date.now();
                do {
                    fail(last());
                    act(() => void jest.advanceTimersToNextTimer());
                } while (Date.now() - start <= outage);
                times.push(Date.now() - start - outage);
                expect(asked).not.toHaveBeenCalled();
                unmount();
            }
            return times;
        };
        const busiest = (times: number[], window: number) =>
            Math.max(...times.map((from) => times.filter((t) => t >= from && t < from + window).length));

        // Back at once: the first tries alone cover two seconds.
        const quick = reconnectTimes(0);
        expect(Math.min(...quick)).toBeGreaterThanOrEqual(1_000);
        expect(Math.max(...quick)).toBeLessThanOrEqual(3_000);
        expect(busiest(quick, 500)).toBeLessThan(TABS * 0.4);

        // A 20-second restart: spread over many seconds, all back within 15.
        const restart = reconnectTimes(20_000);
        expect(Math.max(...restart)).toBeLessThanOrEqual(15_000);
        expect(Math.max(...restart) - Math.min(...restart)).toBeGreaterThan(8_000);
        expect(busiest(restart, 1_000)).toBeLessThan(TABS * 0.25);

        // A slow one, with a migration: still at the quick pace a minute in.
        const slow = reconnectTimes(60_000);
        expect(Math.max(...slow)).toBeLessThanOrEqual(15_000);
        expect(busiest(slow, 1_000)).toBeLessThan(TABS * 0.25);
    });
});

describe('without EventSource', () => {
    it('does nothing and stays idle — SSR and jsdom both lack it', () => {
        delete (globalThis as { EventSource?: unknown }).EventSource;

        const { result } = renderHook(() => useRealtime('notification', jest.fn()));

        expect(constructed).toHaveLength(0);
        expect(result.current).toBe('idle');
    });
});
