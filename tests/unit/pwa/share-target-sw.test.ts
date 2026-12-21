/**
 * The Web Share Target, EXECUTED — the real `public/sw.js` answering the real
 * manifest's POST, read back by the real page module (P11.5, #1202).
 *
 * Three files have to agree and none can import another: the manifest names
 * the action and the form field, the worker (which cannot import from `src/`)
 * stashes under a cache name and key, and `src/lib/pwa/share-stash.ts` reads
 * them back. A rename in any one is a share that silently lands on "no photo".
 * So this test drives the worker's own fetch handler with a multipart POST
 * built from the MANIFEST's field name, and reads the result with the PAGE
 * module — the three are compared by behaviour, not by grepping constants.
 */
import fs from 'node:fs';
import path from 'node:path';

import { PHOTO_HINT_MEDIA } from '@/app-layer/ai/photo-hint-reader';
import { discardSharedPhoto, readSharedPhoto, SHARE_STASH_MAX_AGE_MS } from '@/lib/pwa/share-stash';
import { FakeCacheStorage } from './fake-cache-storage';
import { blankNonCode } from '../../helpers/blank-non-code';

/**
 * `PHOTO_HINT_MAX_BYTES`, read from the usecase's SOURCE: importing the
 * usecase would load Prisma into a worker test. The worker mirrors it by hand
 * (it cannot import `src/`), and the last describe holds the two equal.
 */
function constantFrom(file: string, name: string): number {
    const src = blankNonCode(fs.readFileSync(path.join(process.cwd(), file), 'utf8'));
    const m = src.match(new RegExp(`const ${name} = ([0-9 *]+);`));
    if (!m) throw new Error(`${name} not found in ${file}`);
    return Function(`return (${m[1]});`)() as number;
}
const PHOTO_HINT_MAX_BYTES = constantFrom('src/app-layer/usecases/photo-hint.ts', 'PHOTO_HINT_MAX_BYTES');

const ROOT = process.cwd();
const SW_SRC = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/manifest.webmanifest'), 'utf8')) as {
    share_target: {
        action: string;
        method: string;
        enctype: string;
        params: { files: { name: string; accept: string[] }[] };
    };
};
const ORIGIN = 'https://app.agrent.bg';

type FetchHandler = (event: { request: Request; respondWith: (p: Promise<Response>) => void }) => void;

function loadWorker(cacheStorage: FakeCacheStorage) {
    const handlers: Record<string, FetchHandler> = {};
    const self = {
        addEventListener: (type: string, fn: FetchHandler) => {
            handlers[type] = fn;
        },
        skipWaiting: jest.fn(),
        registration: { scope: '/', showNotification: jest.fn() },
        clients: { matchAll: async () => [], claim: jest.fn() },
        location: { origin: ORIGIN },
    };
    const noop = () => undefined;
    const factory = new Function(
        'self', 'indexedDB', 'caches', 'fetch', 'Response', 'Request', 'URL', 'clients', 'console',
        SW_SRC,
    );
    // The worker resolves `Response.redirect('/share')` against its own URL;
    // node has no worker global, so give the relative form a base.
    const WorkerResponse = class extends Response {
        static redirect(url: string | URL, status?: number): Response {
            return Response.redirect(new URL(url, ORIGIN), status);
        }
    };
    factory(
        self,
        { open: noop },
        cacheStorage,
        jest.fn(),
        WorkerResponse,
        Request,
        URL,
        self.clients,
        { log: noop, warn: noop, error: noop },
    );
    return handlers;
}

function sharePost(file: File | null, field = MANIFEST.share_target.params.files[0].name): Request {
    const fd = new FormData();
    if (file) fd.append(field, file);
    return new Request(new URL(MANIFEST.share_target.action, ORIGIN), { method: 'POST', body: fd });
}

async function dispatch(handlers: Record<string, FetchHandler>, request: Request): Promise<Response | null> {
    let answered: Promise<Response> | null = null;
    handlers.fetch({
        request,
        respondWith: (p) => {
            answered = p;
        },
    });
    return answered ? await answered : null;
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

describe('public/sw.js — the share target POST', () => {
    let storage: FakeCacheStorage;
    beforeEach(() => {
        storage = new FakeCacheStorage();
        (globalThis as unknown as { caches: FakeCacheStorage }).caches = storage;
    });
    afterEach(() => {
        delete (globalThis as unknown as { caches?: FakeCacheStorage }).caches;
    });

    it('stashes the photo and 303s to the landing, where the page reads it back byte for byte', async () => {
        const handlers = loadWorker(storage);
        const res = await dispatch(handlers, sharePost(new File([JPEG], 'нива 3.jpg', { type: 'image/jpeg' })));

        expect(res?.status).toBe(303);
        expect(new URL(res!.headers.get('location')!).pathname).toBe('/share');

        const shared = await readSharedPhoto();
        expect(shared).not.toBeNull();
        expect(shared!.file.name).toBe('нива 3.jpg');
        expect(shared!.file.type).toBe('image/jpeg');
        expect(new Uint8Array(await shared!.file.arrayBuffer())).toEqual(JPEG);
    });

    it('keeps ONE share: a second replaces the first', async () => {
        const handlers = loadWorker(storage);
        await dispatch(handlers, sharePost(new File([JPEG], 'first.jpg', { type: 'image/jpeg' })));
        await dispatch(handlers, sharePost(new File([JPEG], 'second.jpg', { type: 'image/jpeg' })));
        expect((await readSharedPhoto())!.file.name).toBe('second.jpg');
        const [bucket] = await storage.keys();
        expect((await (await storage.open(bucket)).keys()).length).toBe(1);
    });

    it('says so when nothing usable arrived, and clears an older share', async () => {
        const handlers = loadWorker(storage);
        await dispatch(handlers, sharePost(new File([JPEG], 'old.jpg', { type: 'image/jpeg' })));
        const res = await dispatch(handlers, sharePost(null));
        expect(res!.headers.get('location')).toContain('/share?state=empty');
        expect(await readSharedPhoto()).toBeNull();
    });

    it('CONTROL: a field name the manifest does not declare is not picked up', async () => {
        const handlers = loadWorker(storage);
        const res = await dispatch(handlers, sharePost(new File([JPEG], 'x.jpg', { type: 'image/jpeg' }), 'other'));
        expect(res!.headers.get('location')).toContain('state=empty');
    });

    // P11.9 — the stash used to take any size and any declared type, so
    // anything POSTed to /share-target sat on the phone until swept.
    it.each([
        ['a type the manifest does not accept', new File([JPEG], 'x.svg', { type: 'image/svg+xml' })],
        ['an undeclared type', new File([JPEG], 'x.bin')],
        ['HTML', new File(['<script>1</script>'], 'x.html', { type: 'text/html' })],
    ])('refuses %s: nothing stashed, an older share cleared, state=unsupported', async (_l, file) => {
        const handlers = loadWorker(storage);
        await dispatch(handlers, sharePost(new File([JPEG], 'old.jpg', { type: 'image/jpeg' })));
        const res = await dispatch(handlers, sharePost(file));
        expect(res!.headers.get('location')).toContain('/share?state=unsupported');
        expect(await readSharedPhoto()).toBeNull();
    });

    it('refuses a photo larger than the photo hint accepts', async () => {
        const handlers = loadWorker(storage);
        const big = new File([new Uint8Array(PHOTO_HINT_MAX_BYTES + 1)], 'big.jpg', { type: 'image/jpeg' });
        const res = await dispatch(handlers, sharePost(big));
        expect(res!.headers.get('location')).toContain('/share?state=unsupported');
        expect(await readSharedPhoto()).toBeNull();
    });

    it('CONTROL: a photo of exactly the maximum size, of every accepted type, is stashed', async () => {
        const handlers = loadWorker(storage);
        for (const type of MANIFEST.share_target.params.files[0].accept) {
            const edge = new File([new Uint8Array(PHOTO_HINT_MAX_BYTES)], 'edge', { type });
            const res = await dispatch(handlers, sharePost(edge));
            expect(res!.headers.get('location')).not.toContain('state=');
            expect((await readSharedPhoto())!.file.size).toBe(PHOTO_HINT_MAX_BYTES);
        }
    });

    it('leaves every OTHER POST to the network — the worker is not an upload path', async () => {
        const handlers = loadWorker(storage);
        const fd = new FormData();
        fd.append('photo', new File([JPEG], 'x.jpg', { type: 'image/jpeg' }));
        for (const p of ['/api/t/farm/photo-hint', '/share', '/share-target/extra']) {
            const res = await dispatch(handlers, new Request(new URL(p, ORIGIN), { method: 'POST', body: fd }));
            expect(res).toBeNull();
        }
        expect(await storage.keys()).toEqual([]);
    });

    it('the page refuses a stash older than its window, and discards it', async () => {
        const handlers = loadWorker(storage);
        await dispatch(handlers, sharePost(new File([JPEG], 'x.jpg', { type: 'image/jpeg' })));
        expect(await readSharedPhoto(Date.now() + SHARE_STASH_MAX_AGE_MS + 1_000)).toBeNull();
        expect(await readSharedPhoto()).toBeNull();
    });

    it('discardSharedPhoto removes the stash', async () => {
        const handlers = loadWorker(storage);
        await dispatch(handlers, sharePost(new File([JPEG], 'x.jpg', { type: 'image/jpeg' })));
        await discardSharedPhoto();
        expect(await readSharedPhoto()).toBeNull();
    });
});

describe('the manifest declares a share target the destination can accept', () => {
    it('POSTs multipart to the path the worker intercepts', () => {
        expect(MANIFEST.share_target.method).toBe('POST');
        expect(MANIFEST.share_target.enctype).toBe('multipart/form-data');
        expect(SW_SRC).toContain(`const SHARE_TARGET_PATH = '${MANIFEST.share_target.action}'`);
    });

    it('accepts exactly the image types the photo hint accepts', () => {
        // Offering a type the only destination refuses would land a farmer on a
        // page that can do nothing with their photo.
        expect([...MANIFEST.share_target.params.files[0].accept].sort()).toEqual([...PHOTO_HINT_MEDIA].sort());
    });

    it('the worker caps a share at the photo hint maximum and the manifest types (mirrored by hand)', () => {
        expect(constantFrom('public/sw.js', 'SHARE_MAX_BYTES')).toBe(PHOTO_HINT_MAX_BYTES);
        expect(PHOTO_HINT_MAX_BYTES).toBeGreaterThan(1024 * 1024);
        const accept = SW_SRC.match(/const SHARE_ACCEPT = \[([^\]]+)\]/);
        expect(accept).not.toBeNull();
        const types = accept![1].split(',').map((x) => x.trim().replace(/^'|'$/g, '')).filter(Boolean);
        expect(types.sort()).toEqual([...MANIFEST.share_target.params.files[0].accept].sort());
    });
});
