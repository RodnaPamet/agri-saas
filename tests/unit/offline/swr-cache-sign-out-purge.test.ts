/**
 * @jest-environment jsdom
 *
 * A sign-out purge has to survive the page leaving. Navigating away fires
 * `pagehide`, and the provider's own flush used to write the in-memory cache
 * straight back; the IndexedDB tier had no delete path at all.
 *
 * Runs the real provider and the real sweep against a minimal in-memory
 * IndexedDB, because jsdom has none.
 */
type Sweep = typeof import('@/lib/offline/client-data-retention');
type CacheModule = typeof import('@/lib/swr/persistent-cache');

let idb: Map<string, unknown>;

/** Only what `persistent-cache` calls: open, put, get, cursor + delete. */
function installIdb() {
    idb = new Map();
    const later = (fn: () => void) => void Promise.resolve().then(fn);
    const store = (done: () => void) => ({
        put: (value: unknown, key: string) => {
            idb.set(key, value);
            later(done);
        },
        get: (key: string) => {
            const req: Record<string, unknown> = { result: idb.get(key) };
            later(() => (req.onsuccess as () => void)?.());
            return req;
        },
        openCursor: () => {
            const keys = [...idb.keys()];
            const req: Record<string, unknown> = {};
            const step = (i: number) => {
                req.result =
                    i < keys.length
                        ? {
                              value: idb.get(keys[i]),
                              delete: () => idb.delete(keys[i]),
                              continue: () => later(() => step(i + 1)),
                          }
                        : null;
                (req.onsuccess as () => void)();
                if (i >= keys.length) later(done);
            };
            later(() => step(0));
            return req;
        },
    });
    const db = {
        objectStoreNames: { contains: () => true },
        transaction: () => {
            const tx: Record<string, unknown> = {};
            tx.objectStore = () => store(() => (tx.oncomplete as () => void)?.());
            return tx;
        },
    };
    (globalThis as Record<string, unknown>).indexedDB = {
        open: () => {
            const req: Record<string, unknown> = { result: db };
            later(() => (req.onsuccess as () => void)());
            return req;
        },
    };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const KEY = '/api/t/acme/journal';
const onDisk = () =>
    Object.keys(window.localStorage).filter((k) => k.startsWith('agrent-swr:')).length + idb.size;

function hide() {
    window.dispatchEvent(new Event('pagehide'));
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
}

/** A fresh module graph = a fresh page load, so the flag cannot leak across cases. */
function load(): { cache: CacheModule; sweep: Sweep } {
    let cache!: CacheModule;
    let sweep!: Sweep;
    jest.isolateModules(() => {
        cache = require('@/lib/swr/persistent-cache');
        sweep = require('@/lib/offline/client-data-retention');
    });
    return { cache, sweep };
}

/** Over the 1.5 MB localStorage budget, so the bucket spills. */
const BIG = 'x'.repeat(1_600_000);

/** Each case is its own page: drop the listeners the last one registered. */
const registered: Array<() => void> = [];
for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    target.addEventListener = ((type: string, fn: EventListener) => {
        add(type, fn);
        registered.push(() => target.removeEventListener(type, fn));
    }) as typeof target.addEventListener;
}

beforeEach(() => {
    registered.splice(0).forEach((off) => off());
    window.localStorage.clear();
    installIdb();
});

it.each([
    ['localStorage', 'small'],
    ['IndexedDB', BIG],
])('control: without a purge, leaving the page writes the %s tier', async (tier, body) => {
    const { cache } = load();
    cache.createPersistentCacheProvider({ namespace: 'u:acme' }).set(KEY, { data: body });
    hide();
    await settle();
    expect(onDisk()).toBe(1);
    expect(idb.size).toBe(tier === 'IndexedDB' ? 1 : 0);
});

it.each([['small'], [BIG]])('after a purge, leaving the page writes nothing back', async (body) => {
    const { cache, sweep } = load();
    cache.createPersistentCacheProvider({ namespace: 'u:acme' }).set(KEY, { data: body });
    hide();
    await settle();
    expect(onDisk()).toBe(1);

    await sweep.sweepClientStores({ maxAgeMs: 0 });
    expect(onDisk()).toBe(0);
    hide();
    await settle();
    expect(onDisk()).toBe(0);
});

it('a second open tab cannot write the signed-out cache back either', async () => {
    const otherTab = load();
    otherTab.cache.createPersistentCacheProvider({ namespace: 'u:acme' }).set(KEY, { data: 'rows' });
    const { sweep } = load();
    await sweep.sweepClientStores({ maxAgeMs: 0 });
    hide();
    await settle();
    expect(onDisk()).toBe(0);

    // …and the next sign-in, a later page load, caches normally.
    await new Promise((r) => setTimeout(r, 5));
    const next = load();
    next.cache.createPersistentCacheProvider({ namespace: 'u2:acme' }).set(KEY, { data: 'new' });
    hide();
    await settle();
    expect(onDisk()).toBe(1);
});

it('the routine sweep ages spilled buckets and keeps a fresh one', async () => {
    const { sweep } = load();
    const now = Date.now();
    const bucket = (t: number) => JSON.stringify({ v: 2, t, entries: [] });
    idb.set('old', bucket(now - 25 * 60 * 60 * 1000));
    idb.set('fresh', bucket(now - 1000));
    await sweep.sweepClientStores({ now });
    expect([...idb.keys()]).toEqual(['fresh']);
});
