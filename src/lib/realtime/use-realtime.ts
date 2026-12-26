'use client';

/**
 * ONE `EventSource` per browser, shared by every consumer — P7.6 (#1995).
 *
 * ## Why a shared connection rather than one per surface
 *
 * The bell held its own `EventSource`. Live Борса adding a second would mean
 * two long-lived connections per TAB, against a cap of three streams per
 * person (P7.2) — so two tabs would exhaust somebody's budget and the third
 * would be refused. The cap is per person precisely because a person is what
 * costs the server, and that only works if a person's browser opens one
 * connection.
 *
 * So the connection is a module singleton with a reference count: the first
 * subscriber opens it, the last one closes it. Same shape as the server's
 * per-channel refcount in `notification-bus.ts`, and for the same reason — a
 * connection owned by a component is a connection that reopens on every
 * remount.
 *
 * ## Routing is by `kind`, which is why the frame carries one
 *
 * A shared connection carrying undifferentiated ids would make the bell
 * refetch notifications for a listing event and Борса refetch listings for a
 * notification: each surface doing twice the work and seeing half of it as
 * noise. `kind` is a FIELD rather than a named SSE `event:` line — see
 * `stream-frame.ts` for why, and note the consequence here: an unrecognised
 * kind is counted and ignored rather than silently undelivered.
 *
 * ## The connection state is a signal consumers need
 *
 * The bell throttles its poll from 60s to 5 minutes while the stream is
 * healthy, which is the only reason it still polls at all. That throttle was
 * dead code until #1983 because it read a health flag in the same tick that
 * constructed the `EventSource` — `onopen` cannot have fired yet. Here the
 * state is published to subscribers as it changes, so a consumer reacts to a
 * transition rather than sampling a value that cannot be true yet.
 *
 * ## Nothing is closed on error, and a CLOSED source is reopened
 *
 * `readyState` tells the two cases apart for free. CONNECTING means the
 * browser is retrying a real blip; closing by hand would throw away the
 * automatic reconnect that is most of the reason this is SSE. CLOSED means it
 * got a non-200 and has given up for good, which is what one 502 during a
 * deploy produces. So a CLOSED source is replaced after a random pause whose
 * limit grows from three seconds to fifteen. Random, because a deploy closes
 * every open tab in the same second.
 *
 * A deliberate 204 (channel off, no session lineage, the stream cap) also ends
 * CLOSED, and `EventSource` does not say which it was. So after sixteen tries with
 * no open the pace drops to about once a minute, and from there the status is
 * read first with a plain request: after a 401 or 403 the next question waits
 * minutes, because asking soon does not cure an ended session. It is not the
 * last one: the bell keeps this object alive for the life of the tab, and a 403
 * can also mean a database that was unreadable for a moment.
 *
 * No try is started while the page is hidden. Becoming visible, or the network
 * coming back, tries at once. The cost: the app icon's badge counts messages
 * from this stream, so if the stream ends while an installed app is minimised,
 * its number stays old until the app is opened.
 *
 * ## What was missed is refetched, not replayed
 *
 * The server replays from `Last-Event-ID`, which the browser sends only when
 * the SAME source reconnects, and only for notifications. A replaced source
 * starts with no cursor. So a consumer is told when the connection comes back
 * (`onReopen`) and refetches over REST, which can neither repeat nor lose a
 * row. The bell needs no callback: it refetches on every state change.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { StreamEventKind, StreamFrame } from './stream-frame';

/** Where the shared connection points. */
const STREAM_PATH = '/api/me/stream';

export type RealtimeState = 'idle' | 'open' | 'error';

type Listener = (frame: StreamFrame) => void;

interface Shared {
    source: EventSource;
    /** Failures in a row since the connection last opened. */
    failures: number;
    /** The last answer was a 401 or 403. */
    refused: boolean;
    retry: ReturnType<typeof setTimeout> | null;
    /** A status request is out, so nothing else may start one. */
    asking: boolean;
    /** The network came back while down, and no try has started since. */
    networkBack: boolean;
    triedAt: number;
    /** Told when the connection opens after a failure. */
    reopenListeners: Set<() => void>;
    unwatch: () => void;
    /** Listeners by kind. A kind with none is simply not routed. */
    byKind: Map<StreamEventKind, Set<Listener>>;
    /** Notified on every state transition. */
    stateListeners: Set<(s: RealtimeState) => void>;
    state: RealtimeState;
    /** Subscribers across every kind — the refcount. */
    refs: number;
}

/** Tries at the quick pace: two minutes on average and rarely under 80 seconds, so a minute-long restart fits. */
const QUICK_TRIES = 16;
const QUICK_MIN_MS = 1_000;
const QUICK_BASE_MS = 3_000;
const QUICK_MAX_MS = 15_000;
/** The pace once the quick tries are spent. */
const SLOW_RETRY_MS = 60_000;
/** The pause after a 401 or 403. */
const REFUSED_RETRY_MS = 5 * 60_000;

let shared: Shared | null = null;

/** Frames whose `kind` no consumer understood. Exposed for tests and metrics. */
let unroutedFrames = 0;

function setState(s: Shared, next: RealtimeState): void {
    if (s.state === next) return;
    s.state = next;
    for (const l of s.stateListeners) l(next);
}

function open(): Shared {
    if (shared) return shared;

    // `typeof` rather than a feature flag: SSR and jsdom both lack
    // `EventSource`, and the server decides whether the channel is live — the
    // client always ASKS (#1982). A build-time gate is what made this channel
    // unreachable rather than off.
    const s: Shared = {
        source: new EventSource(STREAM_PATH, { withCredentials: true }),
        failures: 0,
        refused: false,
        retry: null,
        asking: false,
        networkBack: false,
        triedAt: 0,
        reopenListeners: new Set(),
        unwatch: () => {},
        byKind: new Map(),
        stateListeners: new Set(),
        state: 'idle',
        refs: 0,
    };

    listen(s);
    s.unwatch = watchPage(s);
    shared = s;
    return s;
}

const isDown = (s: Shared): boolean => s.source.readyState === EventSource.CLOSED;
const isSlow = (s: Shared): boolean => s.failures > QUICK_TRIES;

/** Random over the whole window, so tabs closed together do not return together. */
function pauseMs(s: Shared): number {
    let [min, max] = [QUICK_MIN_MS, Math.min(QUICK_MAX_MS, QUICK_BASE_MS * 2 ** (s.failures - 1))];
    if (isSlow(s)) {
        max = s.refused ? REFUSED_RETRY_MS : SLOW_RETRY_MS;
        min = max / 2;
    }
    return min + Math.random() * (max - min);
}

/** Try again after a pause. A hidden page waits for `wake` instead. */
function scheduleRetry(s: Shared): void {
    if (s.retry || shared !== s || document.hidden) return;
    s.retry = setTimeout(() => {
        s.retry = null;
        retryNow(s);
    }, pauseMs(s));
}

function cancelRetry(s: Shared): void {
    if (s.retry) clearTimeout(s.retry);
    s.retry = null;
}

function retryNow(s: Shared): void {
    s.triedAt = Date.now();
    // At the quick pace the stream itself is the question: asking first would
    // make every tab open two after a deploy.
    if (!isSlow(s)) return reopen(s);
    s.asking = true;
    s.networkBack = false;
    void askStatus().then((status) => {
        s.asking = false;
        if (shared !== s) return;
        s.refused = status === 401 || status === 403;
        // Used even if the page was hidden meanwhile: the server is known to be up.
        if (status === 200) return reopen(s);
        s.failures += 1;
        if (s.networkBack) wake(s);
        else scheduleRetry(s);
    });
}

/** Something changed that makes it worth trying now rather than at the timer. */
function wake(s: Shared): void {
    if (document.hidden || !isDown(s) || s.asking) return;
    // Switching tabs says nothing new about a server that keeps refusing.
    if (!s.networkBack && isSlow(s) && Date.now() - s.triedAt < QUICK_MAX_MS) return scheduleRetry(s);
    cancelRetry(s);
    retryNow(s);
}

function watchPage(s: Shared): () => void {
    const onOnline = () => {
        // Kept, because `wake` can do nothing while hidden or asking.
        s.networkBack = isDown(s);
        wake(s);
    };
    const onVisibility = () => (document.hidden ? cancelRetry(s) : wake(s));
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
        window.removeEventListener('online', onOnline);
        document.removeEventListener('visibilitychange', onVisibility);
    };
}

function reopen(s: Shared): void {
    s.networkBack = false;
    s.source = new EventSource(STREAM_PATH, { withCredentials: true });
    listen(s);
}

/** What the stream answers right now, or null when nothing did. */
async function askStatus(): Promise<number | null> {
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), QUICK_MAX_MS);
    try {
        const res = await fetch(STREAM_PATH, {
            headers: { Accept: 'text/event-stream' },
            cache: 'no-store',
            signal: abort.signal,
        });
        return res.status;
    } catch {
        return null;
    } finally {
        clearTimeout(deadline);
        // Only the status was wanted; an open answer must not hold a slot.
        abort.abort();
    }
}

function listen(s: Shared): void {
    const source = s.source;
    source.onopen = () => {
        const wasDown = s.state === 'error';
        s.failures = 0;
        s.refused = false;
        setState(s, 'open');
        if (wasDown) for (const l of s.reopenListeners) l();
    };
    source.onerror = () => {
        setState(s, 'error');
        if (!isDown(s)) return;
        s.failures += 1;
        scheduleRetry(s);
    };
    source.onmessage = (ev: MessageEvent<string>) => {
        let frame: StreamFrame;
        try {
            frame = JSON.parse(ev.data) as StreamFrame;
        } catch {
            // A frame that is not JSON is not actionable, and throwing here
            // would take down the handler for every subsequent frame.
            unroutedFrames += 1;
            return;
        }
        const listeners = s.byKind.get(frame.kind);
        if (!listeners || listeners.size === 0) {
            // Counted rather than dropped in silence. A kind nobody consumes
            // is the expected state during a rollout — `listing` arrives
            // before anything subscribes to it — and an unrecognised kind is
            // the thing worth being able to see.
            unroutedFrames += 1;
            return;
        }
        for (const l of listeners) l(frame);
    };
}

function close(s: Shared): void {
    cancelRetry(s);
    s.unwatch();
    s.source.close();
}

function release(s: Shared): void {
    s.refs -= 1;
    if (s.refs > 0) return;
    // Last subscriber out closes the connection. Without this a page that
    // unmounts every consumer keeps a stream — and a stream slot — for as long
    // as the tab lives.
    close(s);
    if (shared === s) shared = null;
}

/**
 * Subscribe to one kind of event on the shared connection.
 *
 * Returns the connection state, which transitions `idle` → `open` on the
 * server's first byte and `idle`/`open` → `error` when the browser gives up or
 * retries. A consumer that only wants frames can ignore it.
 *
 * `onReopen` runs when the connection opens after a failure, which includes a
 * first open that took more than one try, and not on an open with no failure
 * before it. A consumer with no poll of its own refetches there, because frames
 * sent meanwhile are gone.
 */
export function useRealtime(
    kind: StreamEventKind,
    onFrame: Listener,
    onReopen?: () => void,
): RealtimeState {
    const [state, setLocalState] = useState<RealtimeState>('idle');

    /**
     * The caller's callbacks, held in a ref so the subscription does not depend
     * on their identity.
     *
     * This is not a micro-optimisation, and the first version of this hook got
     * it wrong in a way a test caught. With `onFrame` in the effect's
     * dependency list, a consumer passing an inline closure re-runs the effect
     * on EVERY render — and the cleanup does not merely re-register, it calls
     * `release()`, which drops the refcount to zero and CLOSES the shared
     * connection. The next effect then opens a new one. So a component that
     * re-rendered on a keystroke would churn the stream, and each new
     * connection takes another of the person's three slots until the old ones
     * lapse.
     *
     * The ref keeps the registered listener stable while always calling the
     * latest callback, so neither a stale closure nor a reopened connection is
     * possible.
     */
    const latest = useRef({ onFrame, onReopen });
    latest.current = { onFrame, onReopen };

    const stable = useCallback<Listener>((frame) => latest.current.onFrame(frame), []);

    useEffect(() => {
        if (typeof EventSource === 'undefined') return;

        const s = open();
        s.refs += 1;

        const listeners = s.byKind.get(kind) ?? new Set<Listener>();
        listeners.add(stable);
        s.byKind.set(kind, listeners);

        const reopened = () => latest.current.onReopen?.();
        s.reopenListeners.add(reopened);
        s.stateListeners.add(setLocalState);
        // Adopt the CURRENT state rather than waiting for the next transition:
        // a consumer mounting onto an already-open connection would otherwise
        // sit at `idle` for ever, which is the dead-branch shape #1983 fixed
        // in the bell.
        setLocalState(s.state);

        return () => {
            listeners.delete(stable);
            if (listeners.size === 0) s.byKind.delete(kind);
            s.reopenListeners.delete(reopened);
            s.stateListeners.delete(setLocalState);
            release(s);
        };
        // `kind` and the STABLE wrapper only. See the ref above for what
        // including the caller's own callback here cost.
    }, [kind, stable]);

    return state;
}

/** Test-only: how many frames no consumer routed. @internal */
export function _unroutedFrameCountForTesting(): number {
    return unroutedFrames;
}

/** Test-only: drop the shared connection and the counter. @internal */
export function _resetRealtimeForTesting(): void {
    if (shared) {
        try {
            close(shared);
        } catch {
            // Already closed — nothing to do.
        }
        shared = null;
    }
    unroutedFrames = 0;
}
