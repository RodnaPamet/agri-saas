/**
 * Client-side data retention — bound how long this device keeps a farm.
 *
 * ## Why this exists
 *
 * Epic B encrypts business content at rest **in the database**. That
 * boundary stops at the Postgres row: anything a client persists sits
 * outside the KEK/DEK hierarchy entirely, in plaintext, on a phone that
 * gets left in a field, sold, or handed to another worker.
 *
 * Two of those stores had no bound at all:
 *
 *  - `agri.offline.fieldop.v1.<taskId>` — the whole `FieldOpView` for
 *    every task an operator has ever opened: parcel names and geometry,
 *    prescription lines, doses, location. `clearFieldSnapshot` was
 *    written with the docstring "e.g. once the job is fully synced +
 *    closed" and had **zero callers**. Monotonic growth, forever, across
 *    sign-out and tenant switch.
 *  - The persistent SWR buckets, whose 24h TTL only fires when that
 *    namespace is hydrated — so a bucket for a tenant the operator has
 *    stopped visiting is never even looked at, let alone expired.
 *
 * ## The design decision that matters: this never touches the outbox
 *
 * An earlier design purged everything including the queue. Reviewing it
 * surfaced three separate ways that goes wrong, and all three are
 * properties of touching the outbox rather than of purging in general:
 *
 *  1. `useOfflineSync.flush()` ends in `refreshOutboxState()`, which
 *     rewrites the manifest from the live queue. Landing between a
 *     manifest clear and a queue clear leaves the manifest full and the
 *     queue empty — which is *precisely* the shape the loss detector
 *     reads as "this phone deleted your work", producing a sticky,
 *     false, unacknowledgeable banner.
 *  2. `flushOutbox` snapshots its items and `store.update()` is an
 *     upsert, so a flush in flight across a purge writes the departing
 *     operator's mutations back into the cleared store.
 *  3. Queued work is the one thing on the device that exists nowhere
 *     else. Deleting it is unrecoverable by definition.
 *
 * So the sweep is scoped to **caches only** — data that can be refetched.
 * Nothing here can lose work, race the flush loop, or trip the loss
 * detector, because it never writes to any store the outbox owns.
 *
 * The one place the outbox is consulted is READ-only and protective: a
 * field snapshot whose task still has queued work is never evicted,
 * because that snapshot is the render source for a cold offline reload
 * of a job the operator is still marking.
 */
import { FIELD_SNAPSHOT_PREFIX, fieldSnapshotWrittenAt } from './field-snapshot';
import { getOutboxStore } from './outbox';
import { purgePersistentCaches, sweepIdbBuckets } from '@/lib/swr/persistent-cache';
import { SHARE_CACHE_SUFFIX, SHARE_STASH_MAX_AGE_MS, stashAge } from '@/lib/pwa/share-stash';

/** Default retention for cached farm data on the device. */
export const CLIENT_DATA_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Stores this sweep MUST NOT touch, and why. Read as a contract: adding
 * anything the outbox owns reintroduces the failure modes above.
 */
export const NEVER_SWEPT: readonly string[] = [
    'agri-offline', // the outbox IndexedDB — unsynced work, exists nowhere else
    'agri.offline.outbox.manifest.v1', // mirrors the queue; clearing it alone fakes a loss
    'agri.offline.lostwork.v1', // a real loss record; clears only on operator ack
    'agri.offline.durability.v1', // the persist() verdict — a measurement, not data
];

/** Cache Storage buckets the sweep may delete wholesale. */
// `rsc` holds Next flight payloads for tenant routes — server-rendered
// tenant data in another wire format, so retention covers it like the rest.
const SWEPT_CACHES = ['fielddata', 'pages', 'rsc'] as const;

/**
 * When the cache sweep last ran. OUR timestamp, in localStorage.
 *
 * Per-entry ageing was considered and rejected for a good reason — "Cache
 * Storage responses carry no write timestamp we control". This sidesteps that
 * entirely: instead of asking how old each entry is, we record when we last
 * swept and do not sweep again until the retention window has elapsed.
 */
const LAST_SWEPT_KEY = 'agri.offline.retention.lastSweptAt';

export interface SweepOptions {
    /** Entries older than this are removed. `0` sweeps everything. */
    maxAgeMs?: number;
    /** Injectable clock, so the behaviour is testable without waiting. */
    now?: number;
}

export interface SweepResult {
    snapshotsRemoved: number;
    snapshotsKept: number;
    swrBucketsRemoved: number;
    cachesRemoved: number;
}

function safeLocalStorage(): Storage | null {
    try {
        return globalThis.localStorage ?? null;
    } catch {
        return null; // private mode / disabled
    }
}

/** Task ids that still have queued outbox work — never evict their snapshots. */
async function tasksWithQueuedWork(): Promise<Set<string>> {
    const ids = new Set<string>();
    try {
        for (const item of await getOutboxStore().all()) {
            // Field-op writes are `/…/field-operations/<taskId>/…`.
            const m = /\/field-operations\/([^/?]+)/.exec(item.url);
            if (m) ids.add(m[1]);
        }
    } catch {
        // Unreadable queue → protect EVERYTHING. Failing closed here costs
        // disk; failing open costs an operator the render source for a job
        // they are still working offline.
        return new Set(['*']);
    }
    return ids;
}

function sweepFieldSnapshots(
    ls: Storage,
    cutoff: number,
    protectedTasks: Set<string>,
): { removed: number; kept: number } {
    let removed = 0;
    let kept = 0;
    const protectAll = protectedTasks.has('*');
    const doomed: string[] = [];

    for (let i = 0; i < ls.length; i++) {
        const key = ls.key(i);
        if (!key || !key.startsWith(FIELD_SNAPSHOT_PREFIX)) continue;
        const taskId = key.slice(FIELD_SNAPSHOT_PREFIX.length);
        if (protectAll || protectedTasks.has(taskId)) {
            kept++;
            continue;
        }
        // A legacy entry has no timestamp. Treat age-unknown as expired:
        // it was written before the wrapper existed, so it is at least as
        // old as this release, and the panel rewrites a snapshot on every
        // mark — an actively-worked job gets a fresh timestamp immediately.
        const writtenAt = fieldSnapshotWrittenAt(ls.getItem(key));
        if (writtenAt !== null && writtenAt > cutoff) {
            kept++;
            continue;
        }
        doomed.push(key);
    }

    // Collect first, delete after: removing during the index walk shifts
    // every later key and silently skips half the store.
    for (const key of doomed) {
        try {
            ls.removeItem(key);
            removed++;
        } catch {
            /* ignore */
        }
    }
    return { removed, kept };
}

function sweepSwrBuckets(ls: Storage, cutoff: number): number {
    const doomed: string[] = [];
    for (let i = 0; i < ls.length; i++) {
        const key = ls.key(i);
        if (!key || !key.startsWith('agrent-swr:')) continue;
        let writtenAt: number | null = null;
        try {
            const parsed = JSON.parse(ls.getItem(key) ?? '') as { t?: unknown };
            writtenAt = typeof parsed?.t === 'number' ? parsed.t : null;
        } catch {
            writtenAt = null; // unparseable → sweep it, it is unusable anyway
        }
        if (writtenAt === null || writtenAt <= cutoff) doomed.push(key);
    }
    for (const key of doomed) {
        try {
            ls.removeItem(key);
        } catch {
            /* ignore */
        }
    }
    return doomed.length;
}

/**
 * Delete the Cache Storage buckets holding tenant data.
 *
 * These are `PAGE_CACHE` (every server-rendered tenant document, rows
 * inline) and `DATA_CACHE` (field-op and location API responses —
 * including `Task.description` / `Task.resolution`, which are Epic B
 * encrypted at rest and cached here DECRYPTED).
 *
 * Callable straight from the window — no service-worker message
 * plumbing, which keeps the change out of `public/sw.js`, the hardest
 * file in this repo to roll back (install deliberately skips
 * `skipWaiting`, so a broken worker waits on operator consent).
 *
 * Whole-bucket delete rather than per-entry ageing: Cache Storage
 * responses carry no write timestamp we control, and the SW repopulates
 * on next use. An age-based per-entry sweep is deliberately deferred.
 */
/**
 * The documents an offline cold launch has to be able to serve.
 *
 * `PRECACHE` in public/sw.js is `['/icon.svg', '/manifest.webmanifest']` — no
 * HTML — so PAGE_CACHE is the ONLY source of an offline navigation, and the SW
 * writes it only on `request.mode === 'navigate'`. In-app router navigation is
 * an RSC fetch, not a document request, so visiting a route online does not
 * make it openable offline.
 */
function offlineShellUrls(): string[] {
    if (typeof location === 'undefined') return [];
    const urls = new Set<string>();
    try {
        // The PWA start_url (public/manifest.webmanifest). A Home Screen launch
        // requests THIS, not whatever route was open last, so keeping only the
        // current document leaves the icon launch broken.
        urls.add(new URL('/tenants', location.origin).href);
        // …and the route actually in use, so returning to it offline works.
        urls.add(location.href);
    } catch {
        /* exotic location — keep nothing rather than throw */
    }
    return [...urls];
}

/**
 * Empty the page bucket of tenant documents, KEEPING the offline shell.
 *
 * An earlier version of this fix deleted the bucket and then re-fetched the
 * shell back. That worked, and it cost a `/tenants` request on EVERY document
 * load — which for a single-tenant user redirects into a full dashboard
 * render. It pushed the mobile drift E2E past its 180s budget. Deleting
 * everything except what we need is the same outcome for no requests at all.
 *
 * Retention is preserved: every other cached tenant document still goes. What
 * survives is the start_url and the document already on screen — the two the
 * next launch would fetch anyway — and a purge (`maxAgeMs: 0`) keeps nothing.
 */
async function emptyPagesExceptShell(bucket: string): Promise<number> {
    const keep = new Set(offlineShellUrls());
    if (keep.size === 0) {
        // No location to derive a shell from (SSR, node). Nothing to protect,
        // so fall back to the original whole-bucket delete.
        return (await caches.delete(bucket)) ? 1 : 0;
    }
    const cache = await caches.open(bucket);
    let removed = 0;
    for (const req of await cache.keys()) {
        if (keep.has(req.url)) continue;
        if (await cache.delete(req)) removed++;
    }
    return removed;
}

/**
 * The Web Share Target stash (P11.5). A routine sweep deletes an entry older
 * than `SHARE_STASH_MAX_AGE_MS` or with no stamp; a purge (sign-out) deletes
 * the bucket. Returns 1 when anything went.
 */
async function sweepShareStash(bucket: string, routine: boolean): Promise<number> {
    if (!routine) return (await caches.delete(bucket)) ? 1 : 0;
    const cache = await caches.open(bucket);
    const now = Date.now();
    let removed = 0;
    for (const req of await cache.keys()) {
        const res = await cache.match(req);
        const age = res ? stashAge(res, now) : null;
        if (age !== null && age <= SHARE_STASH_MAX_AGE_MS) continue;
        if (await cache.delete(req)) removed = 1;
    }
    return removed;
}

/**
 * Has the retention window elapsed since the last cache sweep?
 *
 * The sweep ran on EVERY document load, which is not a 24-hour retention
 * policy — it is "delete everything, every launch". For PAGE_CACHE that cost
 * the offline shell (#851). For DATA_CACHE it costs the offline DATA: an
 * operator who opens My work online, navigates once more, then drives out of
 * signal has an empty queue, because the second document load deleted the
 * `/farm-tasks` response the first one cached.
 *
 * Measured on an iPhone 2026-09-10: DATA_CACHE reported MISSING after ordinary
 * use of the app, and My work showed nothing offline.
 *
 * Returns true when no timestamp is stored, so a device that has never swept
 * sweeps immediately.
 */
function retentionWindowElapsed(now: number, maxAgeMs: number): boolean {
    const ls = safeLocalStorage();
    if (!ls) return true; // cannot remember → behave as before
    const raw = ls.getItem(LAST_SWEPT_KEY);
    const last = raw ? Number(raw) : NaN;
    if (!Number.isFinite(last)) return true;
    return now - last >= maxAgeMs;
}

function markSwept(now: number): void {
    const ls = safeLocalStorage();
    try {
        ls?.setItem(LAST_SWEPT_KEY, String(now));
    } catch {
        /* quota / private mode — the sweep still ran, we just cannot remember */
    }
}

/**
 * Returns the number of buckets emptied, or NULL when the sweep DEFERRED and
 * did no work at all.
 *
 * `0` cannot carry that distinction, and the caller stamps a 24h clock on the
 * strength of it — so a plain `0` meant an offline launch consumed the whole
 * retention window without deleting anything. A phone used mostly in a field
 * could defer the tenant-data sweep indefinitely, one offline launch at a time,
 * while the comment below claimed the opposite.
 */
async function sweepCaches(keepShell: boolean): Promise<number | null> {
    if (typeof caches === 'undefined') return 0;

    // DEFER while offline. The whole-bucket delete above is justified by "the
    // SW repopulates on next use" — which is true with a network and false
    // without one, and this sweep runs once per LAUNCH.
    //
    // Offline the sequence is: the SW serves the shell from PAGE_CACHE so the
    // cold launch succeeds; React hydrates; the sweep deletes PAGE_CACHE; and
    // nothing can repopulate it. The NEXT cold launch has nothing to serve. So
    // an offline cold launch worked exactly once per online session — on a
    // product whose operators are in fields without signal.
    //
    // `navigator.onLine === true` does NOT prove reachability (a captive portal
    // or dead uplink still reads as online), so this is not a guarantee that a
    // repopulate will succeed. But `false` IS a reliable negative: the browser
    // is telling us there is no network at all, and deleting the only offline
    // shell in that state is never right. Treat this as "obviously cannot
    // repopulate", not as "definitely can".
    //
    // Deferral, not exemption — the next online launch sweeps as before, so
    // this is not an unbounded retention hole. That sentence was FALSE for as
    // long as this returned 0: the caller could not tell a deferral from a
    // clean sweep, stamped `lastSweptAt` anyway, and the next online launch
    // inside 24h found the window closed and skipped. Returning null is what
    // makes the claim true. Pinned in both directions by
    // tests/unit/offline/client-data-retention-caches.test.ts, which is also
    // the first thing that ever executed this function.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    let removed = 0;
    // Remembered across the delete so the shell can be primed back into the
    // SAME bucket: the name carries the SW's CACHE_VERSION, which this module
    // cannot import (public/sw.js is not part of the bundle).
    try {
        for (const name of await caches.keys()) {
            // P11.5 — a share the person never finished. Aged per ENTRY, not
            // deleted whole, because the routine sweep can run on the very
            // launch the share arrived on, and that photo exists nowhere else
            // on the device's Agrent side yet. A purge takes it regardless.
            if (name.endsWith(`-${SHARE_CACHE_SUFFIX}`)) {
                removed += await sweepShareStash(name, keepShell);
                continue;
            }
            if (!SWEPT_CACHES.some((suffix) => name.endsWith(`-${suffix}`))) continue;
            // The page bucket keeps the offline shell; everything else — and
            // all of fielddata — goes whole, as before.
            if (keepShell && name.endsWith('-pages')) {
                removed += await emptyPagesExceptShell(name);
                continue;
            }
            if (await caches.delete(name)) removed++;
        }
    } catch {
        /* Cache Storage unavailable — nothing to do */
    }
    return removed;
}

/**
 * Sweep expired cached farm data off this device.
 *
 * Never throws: a retention sweep must not be able to break the app it
 * is protecting.
 */
export async function sweepClientStores(options: SweepOptions = {}): Promise<SweepResult> {
    const { maxAgeMs = CLIENT_DATA_MAX_AGE_MS, now = Date.now() } = options;
    const cutoff = now - maxAgeMs;
    const result: SweepResult = {
        snapshotsRemoved: 0,
        snapshotsKept: 0,
        swrBucketsRemoved: 0,
        cachesRemoved: 0,
    };

    // A purge stops the SWR writers FIRST, before anything is awaited: the page
    // that is signing out flushes its in-memory cache on the way out, and that
    // write would put back what the lines below remove. The routine sweep only
    // ages the spilled buckets, which nothing else ever deleted.
    if (maxAgeMs === 0) await purgePersistentCaches(now);
    else await sweepIdbBuckets(cutoff);

    const ls = safeLocalStorage();
    if (ls) {
        const protectedTasks = await tasksWithQueuedWork();
        const snapshots = sweepFieldSnapshots(ls, cutoff, protectedTasks);
        result.snapshotsRemoved = snapshots.removed;
        result.snapshotsKept = snapshots.kept;
        result.swrBucketsRemoved = sweepSwrBuckets(ls, cutoff);
    }
    // Prime on a routine sweep, never on a purge: signOutAndPurge passes
    // maxAgeMs 0 and must leave nothing behind on the device.
    // Cadence, not every-launch. A purge (maxAgeMs 0) always sweeps; otherwise
    // the caches are swept at most once per retention window, which is what a
    // 24h bound actually means. Without this the offline caches are destroyed
    // on every document load and the app has nothing to work with in a field.
    if (maxAgeMs === 0 || retentionWindowElapsed(now, maxAgeMs)) {
        const removed = await sweepCaches(maxAgeMs > 0);
        // null means it DEFERRED (offline) and touched nothing. Stamping the
        // clock there spends the retention window on a sweep that never
        // happened, which is precisely what a field phone does every launch.
        if (removed !== null) {
            result.cachesRemoved = removed;
            if (maxAgeMs > 0) markSwept(now);
        }
    }
    return result;
}
