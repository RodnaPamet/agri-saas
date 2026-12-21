/**
 * The retention sweep and an unfinished share (P11.5).
 *
 * A share the person never finished must not stay on the phone, and the
 * routine sweep must not take a share that has only just arrived — it can run
 * on the very launch the share sheet opened. Sign-out takes it regardless.
 */
import { sweepClientStores } from '@/lib/offline/client-data-retention';
import { SHARE_STASH_KEY, SHARE_STASH_MAX_AGE_MS, SHARED_AT_HEADER } from '@/lib/pwa/share-stash';
import { FakeCacheStorage } from './fake-cache-storage';

const BUCKET = 'agrent-v1-share';

async function stash(storage: FakeCacheStorage, sharedAt: number | null): Promise<void> {
    const headers: Record<string, string> = { 'content-type': 'image/jpeg' };
    if (sharedAt !== null) headers[SHARED_AT_HEADER] = String(sharedAt);
    await (await storage.open(BUCKET)).put(SHARE_STASH_KEY, new Response(new Uint8Array([1]), { headers }));
}

async function stashed(storage: FakeCacheStorage): Promise<boolean> {
    if (!(await storage.has(BUCKET))) return false;
    return (await (await storage.open(BUCKET)).keys()).length > 0;
}

describe('sweepClientStores — the share stash', () => {
    let storage: FakeCacheStorage;
    beforeEach(() => {
        storage = new FakeCacheStorage();
        (globalThis as unknown as { caches: FakeCacheStorage }).caches = storage;
    });
    afterEach(() => {
        delete (globalThis as unknown as { caches?: FakeCacheStorage }).caches;
    });

    it('keeps a share that has just arrived', async () => {
        await stash(storage, Date.now());
        await sweepClientStores();
        expect(await stashed(storage)).toBe(true);
    });

    it('removes a share older than its window', async () => {
        await stash(storage, Date.now() - SHARE_STASH_MAX_AGE_MS - 60_000);
        await sweepClientStores();
        expect(await stashed(storage)).toBe(false);
    });

    it('removes a share with no stamp — it cannot be aged, so it is not kept', async () => {
        await stash(storage, null);
        await sweepClientStores();
        expect(await stashed(storage)).toBe(false);
    });

    it('a sign-out purge removes even a fresh share', async () => {
        await stash(storage, Date.now());
        await sweepClientStores({ maxAgeMs: 0 });
        expect(await storage.has(BUCKET)).toBe(false);
    });
});
