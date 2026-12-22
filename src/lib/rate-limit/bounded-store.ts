/**
 * Writing an in-memory rate-limit counter, with a ceiling on how many are kept.
 *
 * Every in-process limiter here keys a `Map` on something the caller chooses,
 * directly or not: an address, a User-Agent, a presented token, an email. A
 * window that has ended is only noticed when the same key comes back, so
 * without this a caller who never repeats a key adds an entry that stays for
 * the life of the process.
 *
 * Past the ceiling the ended windows go first, and then the counters touched
 * longest ago. That order matters: a counter somebody is still hitting is the
 * newest entry, so filling the map cannot push out one's own.
 *
 * No imports, because the Edge limiters and the Node ones both load it.
 */

/** Far above honest traffic in one window, and a few megabytes at most. */
export const MAX_COUNTERS = 50_000;

/** A sweep reads the whole map, so a flood must not cause one per request. */
const SWEEP_INTERVAL_MS = 1_000;

const lastSweep = new WeakMap<object, number>();

/** Drop every counter whose window has ended. */
export function sweepExpiredCounters<V>(
    store: Map<string, V>,
    expiresAt: (value: V) => number,
    now: number = Date.now(),
): void {
    lastSweep.set(store, now);
    for (const [key, value] of store) {
        if (expiresAt(value) <= now) store.delete(key);
    }
}

/** Store a counter. Use this instead of `store.set` in every limiter. */
export function putCounter<V>(
    store: Map<string, V>,
    key: string,
    value: V,
    expiresAt: (value: V) => number,
    max: number = MAX_COUNTERS,
): void {
    // Re-inserted rather than overwritten: a Map keeps insertion order, and
    // this is what makes "first entry" mean "touched longest ago".
    store.delete(key);
    store.set(key, value);
    if (store.size <= max) return;

    const now = Date.now();
    if (now - (lastSweep.get(store) ?? 0) >= SWEEP_INTERVAL_MS) {
        sweepExpiredCounters(store, expiresAt, now);
    }
    for (const oldest of store.keys()) {
        if (store.size <= max) break;
        store.delete(oldest);
    }
}
