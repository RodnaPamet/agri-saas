/**
 * Roadmap-6 P3 — per-tenant persistent SWR cache provider.
 *
 * The PWA's SWR cache is memory-only by default: relaunch the app (or
 * let iOS/Android evict the tab) and the next cold start refetches the
 * WHOLE farm — every list, over rural LTE. This module gives SWR a
 * durable, self-evicting cache backing so a relaunch paints instantly
 * from disk and only revalidates (cheaply, thanks to the ETag/304 seam)
 * in the background.
 *
 * Design — two tiers, one Map:
 *
 *   • **localStorage (small / fast).** Read SYNCHRONOUSLY, so the saved
 *     rows need no request. On a full page load that happens right after
 *     React has matched the server's HTML, never during it (see
 *     `connectPersistentCache`); on a farm switch, at construction. This is
 *     the tier the rendered test exercises. Bodies serializing under
 *     `LS_BYTE_BUDGET` live here.
 *
 *   • **IndexedDB (large / durable).** Hydrated best-effort and
 *     ASYNCHRONOUSLY (IDB has no sync API); it backfills entries too
 *     large for localStorage. If IndexedDB is unavailable (private
 *     mode, old WebView, disabled) the whole tier silently no-ops and
 *     localStorage carries the load — never a crash.
 *
 * Isolation — the cache bucket is keyed PER TENANT (`namespace`), so a
 * shared device that signs into two tenants never lets one tenant's
 * cached rows surface under the other. The caller
 * (`SWRPersistenceProvider`) derives the namespace from the active
 * tenant slug and remounts `SWRConfig` when it changes, giving each
 * tenant its own freshly-hydrated Map.
 *
 * Self-eviction — every persisted bucket carries a schema `v` (bump
 * `SWR_CACHE_VERSION` to invalidate all buckets on a shape change) and
 * a write timestamp `t`. On hydrate, a bucket older than `maxAgeMs`
 * (default 24h) or from a stale version is dropped wholesale — stale
 * data never resurrects.
 */

/**
 * Bump on any change to the persisted entry shape (or to force-evict
 * every client's on-disk cache after a data-model change). A bucket
 * written under a different version is ignored on read.
 *
 * **2 (2026-08-19)** — the persist allowlist below. The bump is the
 * REMEDIATION, not bookkeeping: v1 buckets on real devices already hold
 * responses the allowlist now excludes, and nothing else removes them.
 * The 24h TTL only fires when that namespace is hydrated, and the
 * IndexedDB tier has no delete path at all — so a phone that never opens
 * the Rent page again keeps its lease PII indefinitely. `parseBucket`
 * rejects a wrong-version bucket wholesale, so bumping erases every
 * existing bucket, both tiers, on the next launch.
 *
 * (The IndexedDB tier has had a delete path since 2026-12-22:
 * `purgePersistentCaches` on sign-out and `sweepIdbBuckets` in the routine
 * retention sweep. The bump is still what invalidates every bucket at once.)
 */
export const SWR_CACHE_VERSION = 2;

/** Default max age of a persisted bucket before it self-evicts. */
export const SWR_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * The ONLY endpoints whose responses may be written to disk.
 *
 * ## Why an allowlist and not a denylist
 *
 * A denylist protects what someone remembered to list, and this repo
 * already ran that experiment. `ParcelLease.lessorName` / `lessorEik` sit
 * in the Epic B `ENCRYPTED_FIELDS` manifest *precisely because* they are
 * personal data about a third party the farm contracts with — and they
 * still reached plaintext `localStorage`, because persisting them
 * required nobody's decision. It required only that the Rent page use
 * `useTenantSWR` like every other list. Nobody connected the two facts
 * for the entire life of the feature.
 *
 * No static analysis can decide "is this response sensitive". So the
 * question is only which way the omission fails:
 *
 *   - a forgotten DENYLIST entry writes personal data to a phone;
 *   - a forgotten ALLOWLIST entry costs one cold-start refetch.
 *
 * The second is the cost this cache exists to avoid, which makes it a
 * real cost — and still the right one to pay. It also closes the CLASS:
 * an endpoint nobody has written yet is safe by default.
 *
 * ## What belongs here
 *
 * The lists the cold-start work (Roadmap-6 P3) was actually built for —
 * the four that got `jsonWithETag` for conditional revalidation — plus
 * the treatment form's reads (#1845, owner ruling 2026-10-15).
 *
 * Adding an entry means deciding that this response is acceptable on a
 * phone that may be lost, sold, or handed to another worker. If it
 * carries names, contacts, identifiers, financial terms or anything from
 * `ENCRYPTED_FIELDS`, the answer is no — leave it memory-only and let it
 * refetch.
 *
 * ## The #1845 additions, and what each puts on disk
 *
 * «Нов запис» (#1740) could not be OPENED without signal while the same
 * screen on the phone opens from cache, because its four reads were not
 * here. The write was already queued through the outbox (#1830), which
 * protects work typed before the signal dropped and cannot help a form
 * that was never fillable. Two farmers at the same fence, one on a phone
 * and one on a tablet, got different answers to "can I record this spray".
 *
 *   - `/items` — the tenant's product catalogue. Reference data; no
 *     person appears in it.
 *   - `/units` — units of measure. Reference data.
 *   - `/parcels/by-crop` — two shapes behind one entry, because
 *     `tenantRelativePath` strips the query. With no `crop` it is crop
 *     names and areas and NO geometry, by that route's own design ("the
 *     crop picker draws nothing"). With one it adds parcel `name`,
 *     `areaHa`, `locationName` and real `geometry`, up to 5000 parcels.
 *
 * **The geometry is the deliberate part.** It is the first parcel
 * geometry this cache has ever written to disk, and it was ruled on
 * rather than defaulted: it is the operator's OWN farm rather than a
 * third party, it is the shape step two renders and the map draws, and
 * `/locations` — allowlisted since P3 — already writes the farm owner's
 * `name` in plaintext, so a person's name was on disk before any of
 * this. What is NOT here, and must not be added by analogy, is
 * `/leases` or `/reports/rent-roll`: `ParcelLease.lessorName` and
 * `lessorEik` are in `ENCRYPTED_FIELDS` precisely because they are
 * personal data about somebody who never agreed to use this product.
 * `tests/guards/swr-persist-allowlist.test.ts` names those paths so the
 * analogy fails loudly.
 *
 * On a large farm the per-crop geometry will exceed `LS_BYTE_BUDGET` and
 * the bucket spills to IndexedDB, which is the designed path for a big
 * payload and needs no decision here.
 *
 * The 24h whole-bucket age is UNCHANGED (owner ruling, same date). A
 * parcel's crop changes a few times a year, so a longer window was on
 * the table and declined, on the argument that a stale entry costs one
 * conditional request wherever there IS signal.
 *
 * **That argument was not true when it was made.** All three new routes
 * answered with a plain JSON response and no `ETag`, so a revalidation
 * was a FULL body — which for a crop's parcels is up to 5000 geometries
 * on the rural LTE this whole cache exists for. The same change wires
 * `jsonWithETag` into all three, which is also CLAUDE.md's standing rule
 * for a cacheable list GET; without that half, allowlisting these paths
 * would have traded an unopenable form for a heavier one. Do not reason
 * from the 304 seam without checking the route still has it.
 *
 * Per-key ages are not something this bucket can express — it carries
 * one timestamp for the whole tenant. The consequence, recorded rather
 * than fixed, is that a farmer returning after a day off still starts
 * cold on every path here.
 */
const PERSISTABLE_PATHS: readonly string[] = [
    '/journal',
    '/farm-tasks',
    '/locations',
    '/exchange/listings',
    // #1845 — the two-step treatment form. `/units` covers
    // `/units?measure=RATE` and `/parcels/by-crop` covers `?crop=…`,
    // because the matcher compares a query-stripped path. The cache
    // ENTRIES stay keyed by the raw URL, so the two by-crop reads are
    // stored separately and do not overwrite each other.
    '/items',
    '/units',
    '/parcels/by-crop',
    // #2725 — the «Оферти» feed. Supplier advertising copy: commercial content
    // every farm sees the same of, with no personal data in it, so this is the
    // easy direction of this allowlist. Decided rather than defaulted, because
    // adding an entry means accepting the response on a phone that may be lost
    // or sold — the question `ParcelLease.lessorName` exists to force.
    '/offers',
    // #2980 — «Вдъхновение». The FULL path, not `/library/books`:
    // `tenantRelativePath` strips only the `/api/t/<slug>/` prefix and hands a
    // non-tenant key back unchanged, so a tenant-relative spelling here would
    // match nothing and persist nothing — silently, which is why the shape is
    // spelled out rather than left to the reader.
    //
    // The prefix matcher means this one entry covers the directory AND the
    // TEXT of every book. That is the decision, not a side effect: the offline
    // copy worth having is the chapters. Accepting it means accepting a
    // published book on a phone that may be lost or sold — public-domain text
    // every reader sees the same of, carrying no personal data, which is the
    // easy direction of this allowlist. `ParcelLease.lessorName` is the
    // question it exists to force, and a book is not it.
    //
    // No apostrophes in this comment, deliberately: the guard over this list
    // parses it as TEXT, and an apostrophe opens what its extractor reads as a
    // string literal. A first draft said "each book" with a possessive and
    // produced two garbage entries plus a count of 10.
    '/api/library/books',
];

/**
 * Normalise an SWR key to a tenant-relative path.
 *
 * Keys are resolved absolute URLs (`useTenantSWR` builds
 * `/api/t/<slug>/<path>`), so strip the query, the hash and the tenant
 * prefix. A key that does not match that shape — a non-tenant endpoint
 * like `/api/auth/me`, or a bespoke key — returns as-is and simply will
 * not match the allowlist, which is the safe outcome.
 */
export function tenantRelativePath(key: string): string {
    const withoutQuery = key.split('?')[0].split('#')[0];
    const m = /^\/api\/t\/[^/]+(\/.*)?$/.exec(withoutQuery);
    return m ? (m[1] ?? '/') : withoutQuery;
}

/**
 * May this SWR key's response be written to disk?
 *
 * Segment-aware on purpose: `startsWith('/leases')` would also match
 * `/leases-summary`, and a prefix test that leaks a neighbouring
 * endpoint is the same bug as a denylist.
 */
export function isPersistableKey(key: string): boolean {
    const path = tenantRelativePath(key);
    return PERSISTABLE_PATHS.some((p) => path === p || path.startsWith(p + '/'));
}

const LS_PREFIX = 'agrent-swr';
/**
 * Serialized-payload ceiling for the localStorage tier (~1.5 MB, safely
 * under the ~5 MB per-origin localStorage cap once other keys are
 * accounted for). Above this the bucket goes to IndexedDB instead.
 */
const LS_BYTE_BUDGET = 1_500_000;

const IDB_NAME = 'agrent-swr-cache';
const IDB_STORE = 'buckets';

/** A single SWR key → its cached `data` (transient state is dropped). */
type SerializedEntry = [key: string, data: unknown];

interface PersistedBucket {
    v: number;
    t: number;
    entries: SerializedEntry[];
}

/**
 * Minimal SWR cache-state shape we read/write. SWR stores richer state
 * per key (`isValidating`, `isLoading`, …) but only `data` is worth
 * persisting; transient flags and non-serializable `error` objects are
 * intentionally dropped. Structurally assignable to SWR's own `State`
 * so a `Map<string, SwrState>` satisfies SWR's `Cache` contract.
 */
export interface SwrState {
    data?: unknown;
    error?: unknown;
}

type CacheMap = Map<string, SwrState>;

export interface PersistentCacheOptions {
    /** Per-tenant bucket key (usually the tenant slug). */
    namespace: string;
    /** Override the default 24h eviction window (tests). */
    maxAgeMs?: number;
    /** Injectable clock (tests). */
    now?: () => number;
    /**
     * Injectable localStorage-like store (tests). Defaults to the real
     * `window.localStorage` when available.
     */
    storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}

export function storageKey(namespace: string): string {
    return `${LS_PREFIX}:v${SWR_CACHE_VERSION}:${namespace}`;
}

function resolveLocalStorage(
    override: PersistentCacheOptions['storage'],
): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
    if (override !== undefined) return override;
    try {
        if (typeof window !== 'undefined' && window.localStorage) {
            return window.localStorage;
        }
    } catch {
        // Access to localStorage can throw in sandboxed iframes / private
        // mode — treat as unavailable.
    }
    return null;
}

/** A valid, in-window bucket, or null if stale / malformed / wrong version. */
function parseBucket(
    raw: string | null,
    now: number,
    maxAgeMs: number,
): PersistedBucket | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as PersistedBucket;
        if (
            !parsed ||
            parsed.v !== SWR_CACHE_VERSION ||
            typeof parsed.t !== 'number' ||
            !Array.isArray(parsed.entries)
        ) {
            return null;
        }
        if (now - parsed.t > maxAgeMs) return null; // stale → self-evict
        return parsed;
    } catch {
        return null;
    }
}

/** Puts one saved response into the cache. */
type RestoreEntry = (key: string, data: unknown) => void;

function applyBucket(map: CacheMap, bucket: PersistedBucket, restore: RestoreEntry): void {
    for (const [key, data] of bucket.entries) {
        if (typeof key !== 'string' || map.has(key)) continue;
        // Gate the READ too, not just the write. Without this a bucket
        // already on disk keeps rehydrating its now-disallowed entries
        // into memory, and the next flush is not guaranteed to run — so
        // the data would keep surfacing in the UI even though nothing
        // would write it again. Belt and braces alongside the version
        // bump, which is what actually erases those bytes.
        if (!isPersistableKey(key)) continue;
        restore(key, data);
    }
}

/** Collect the persistable subset of the live cache: keys with data, no error. */
function collectEntries(map: CacheMap): SerializedEntry[] {
    const entries: SerializedEntry[] = [];
    for (const [key, value] of map.entries()) {
        if (typeof key !== 'string' || key.startsWith('$')) continue;
        // The allowlist gate. `collectEntries` is the single write
        // funnel — `flush()` serialises ONE entries array and uses it for
        // both the localStorage write and the IndexedDB spill — so
        // gating here covers both tiers and every spill path.
        if (!isPersistableKey(key)) continue;
        const state = value as SwrState | undefined;
        if (!state || state.data === undefined || state.error !== undefined) {
            continue;
        }
        entries.push([key, state.data]);
    }
    return entries;
}

// ─── IndexedDB tier (best-effort, async, never throws) ───────────────

function idbAvailable(): boolean {
    try {
        return typeof indexedDB !== 'undefined' && indexedDB !== null;
    } catch {
        return false;
    }
}

function openIdb(): Promise<IDBDatabase | null> {
    return new Promise((resolve) => {
        try {
            const req = indexedDB.open(IDB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(IDB_STORE)) {
                    db.createObjectStore(IDB_STORE);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}

async function idbRead(key: string): Promise<string | null> {
    if (!idbAvailable()) return null;
    const db = await openIdb();
    if (!db) return null;
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(IDB_STORE, 'readonly');
            const req = tx.objectStore(IDB_STORE).get(key);
            req.onsuccess = () =>
                resolve(typeof req.result === 'string' ? req.result : null);
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        } finally {
            // db closes with the transaction lifecycle; no explicit close
            // to avoid racing an in-flight request.
        }
    });
}

async function idbWrite(key: string, payload: string): Promise<void> {
    if (!idbAvailable()) return;
    const db = await openIdb();
    // Re-checked after the await: a write that was still opening the database
    // when the purge ran must not land after it. One that already opened its
    // transaction is ordered before the purge's by IndexedDB itself.
    if (!db || disposed) return;
    await new Promise<void>((resolve) => {
        try {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            tx.objectStore(IDB_STORE).put(payload, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
        } catch {
            resolve();
        }
    });
}

/**
 * Delete spilled buckets written at or before `cutoff`, and any whose age
 * cannot be read. Returns how many went. Never throws.
 *
 * Only the head of each payload is matched: a spilled bucket is by definition
 * over 1.5 MB, and parsing it whole to learn its age would cost a launch.
 */
export async function sweepIdbBuckets(cutoff: number): Promise<number> {
    if (!idbAvailable()) return 0;
    const db = await openIdb();
    if (!db) return 0;
    return new Promise<number>((resolve) => {
        let removed = 0;
        try {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            const req = tx.objectStore(IDB_STORE).openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) return;
                const head = typeof cursor.value === 'string' ? cursor.value.slice(0, 64) : '';
                const t = /^\{"v":\d+,"t":(\d+)[,}]/.exec(head);
                if (!t || Number(t[1]) <= cutoff) {
                    cursor.delete();
                    removed++;
                }
                cursor.continue();
            };
            tx.oncomplete = () => resolve(removed);
            tx.onerror = () => resolve(removed);
            tx.onabort = () => resolve(0);
        } catch {
            resolve(0);
        }
    });
}

// ─── Sign-out purge ──────────────────────────────────────────────────

/**
 * Set by the sign-out purge, never cleared. Leaving the page fires `pagehide`,
 * and `flush` would otherwise serialise the still-populated Map back to the
 * disk the purge had just emptied, under a fresh timestamp.
 *
 * It is per page load on purpose. A sign-out that fails leaves the person on a
 * working page whose cache is memory-only until the next load, which costs one
 * refetch and cannot leak.
 */
let disposed = false;

/**
 * When a purge last ran on this device. It covers the OTHER open tabs, whose
 * module state the flag above cannot reach: a provider created before this
 * moment holds the signed-out person's data and may not write it. Not under
 * the `agrent-swr:` prefix, because the sweep deletes that prefix.
 */
const PURGED_AT_KEY = 'agrent-swr-purged-at';

/** Stop every writer, then empty the IndexedDB tier. Never throws. */
export async function purgePersistentCaches(now: number = Date.now()): Promise<void> {
    disposed = true;
    try {
        resolveLocalStorage(undefined)?.setItem(PURGED_AT_KEY, String(now));
    } catch {
        /* quota / private mode: this tab is still covered by the flag */
    }
    await sweepIdbBuckets(Number.POSITIVE_INFINITY);
}

function purgedSince(
    ls: Pick<Storage, 'getItem'> | null,
    createdAt: number,
): boolean {
    if (disposed) return true;
    try {
        const at = Number(ls?.getItem(PURGED_AT_KEY) ?? NaN);
        return Number.isFinite(at) && at >= createdAt;
    } catch {
        return false;
    }
}

/**
 * Create a Map suitable for SWR's `provider` option, already holding the saved
 * rows and wired to flush back on tab-hide.
 *
 * NOT for the first render of a full page load: the server rendered without
 * these rows, so a cache that has them during hydration is a mismatch. That
 * case starts from an empty Map and calls `connectPersistentCache` afterwards.
 *
 * Safe to call on the server (returns a plain empty Map — every browser
 * API is feature-detected).
 */
export function createPersistentCacheProvider(
    opts: PersistentCacheOptions,
): CacheMap {
    const map: CacheMap = new Map<string, SwrState>();
    // Seed as an SWR state object; SWR reads `.data`.
    connectPersistentCache(map, opts, (key, data) => map.set(key, { data }));
    return map;
}

/** Caches already connected, so a repeated effect cannot connect one twice. */
const connected = new WeakSet<CacheMap>();

/**
 * Read the saved rows into `map` through `restore`, and save the map back on
 * tab-hide. Does nothing for a map that is already connected.
 *
 * Reading and saving are ONE step on purpose: a cache that has not read its
 * bucket yet must not write it either, or leaving the page during hydration
 * would replace what the phone has saved with an empty list.
 */
export function connectPersistentCache(
    map: CacheMap,
    opts: PersistentCacheOptions,
    restore: RestoreEntry,
): void {
    if (connected.has(map)) return;
    connected.add(map);
    const key = storageKey(opts.namespace);
    const now = opts.now ?? Date.now;
    const createdAt = now();
    const maxAgeMs = opts.maxAgeMs ?? SWR_CACHE_MAX_AGE_MS;
    const ls = resolveLocalStorage(opts.storage);

    // 1. Synchronous hydrate from localStorage.
    try {
        const bucket = parseBucket(ls?.getItem(key) ?? null, now(), maxAgeMs);
        if (bucket) applyBucket(map, bucket, restore);
        else if (ls) {
            // Drop a stale/mismatched bucket so it can't be re-read.
            try {
                ls.removeItem(key);
            } catch {
                /* ignore */
            }
        }
    } catch {
        /* hydration is best-effort */
    }

    // 2. Async best-effort backfill from IndexedDB (large buckets). Only
    //    fills keys not already present from localStorage.
    void (async () => {
        try {
            const bucket = parseBucket(await idbRead(key), now(), maxAgeMs);
            if (bucket) applyBucket(map, bucket, restore);
        } catch {
            /* ignore */
        }
    })();

    // 3. Flush on tab-hide (the last reliable moment before eviction).
    if (typeof window !== 'undefined') {
        const flush = () => {
            if (purgedSince(ls, createdAt)) return;
            try {
                const entries = collectEntries(map);
                const payload = JSON.stringify({
                    v: SWR_CACHE_VERSION,
                    t: now(),
                    entries,
                } satisfies PersistedBucket);

                if (payload.length <= LS_BYTE_BUDGET) {
                    try {
                        ls?.setItem(key, payload);
                    } catch {
                        // Quota exceeded → spill the whole bucket to IDB.
                        void idbWrite(key, payload);
                    }
                } else {
                    // Too big for the small tier: clear it and use IDB.
                    try {
                        ls?.removeItem(key);
                    } catch {
                        /* ignore */
                    }
                    void idbWrite(key, payload);
                }
            } catch {
                /* flush is best-effort */
            }
        };

        window.addEventListener('pagehide', flush);
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden') flush();
            });
        }
    }
}
