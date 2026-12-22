/**
 * A 403 about the SESSION holds the queue; a 403 about ONE write does not.
 *
 * Both drains used to read every 403 as a refused session: park the item
 * `auth`, stop the pass. The next flush asks who is signed in, un-parks the
 * item and sends it first again, so one write the person may not make (a task
 * their role cannot create, a treatment somebody else recorded) kept
 * everything queued behind it on the phone.
 *
 * Both drains are EXECUTED here, the real `public/sw.js` included; the worker
 * harness is `outbox-completion-expectation.test.ts`'s, over a queue that
 * remembers its writes. `tests/guards/outbox-session-refusals-mirror-the-sw`
 * holds the two code lists together.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { InMemoryOutboxStore, type OutboxItem } from '@/lib/offline/outbox';
import {
    fetchSender,
    flushOutbox,
    readRefusalCode,
    SESSION_REFUSAL_CODES,
    unblockAuthParks,
} from '@/lib/offline/sync';

type Answer = { status: number; body?: unknown };
const coded = (code: string): Answer => ({ status: 403, body: { error: { code, message: 'x' } } });

const row = (id: string, createdAt: number) => ({
    id,
    url: `/api/t/acme/${id}`,
    method: 'POST',
    body: {},
    label: id,
    createdAt,
    attempts: 0,
    queuedByUserId: 'operator-a',
});

function respond(a: Answer) {
    return {
        status: a.status,
        ok: a.status < 400,
        headers: { get: () => null },
        json: async () => {
            if (a.body === undefined) throw new SyntaxError('not JSON');
            return a.body;
        },
    };
}

interface Outcome {
    sent: string[];
    queue: Array<Record<string, unknown>>;
}

/** Queue `first` then `second`, answer the first as given, drain once. */
type Drain = (first: Answer) => Promise<Outcome>;

const pageDrain: Drain = async (first) => {
    const store = new InMemoryOutboxStore();
    await store.add(row('first', 1) as OutboxItem);
    await store.add(row('second', 2) as OutboxItem);
    const sent: string[] = [];
    const realFetch = global.fetch;
    global.fetch = (async (url: string) => {
        sent.push(url);
        return respond(url.endsWith('/first') ? first : { status: 201, body: {} });
    }) as unknown as typeof fetch;
    try {
        await flushOutbox(store, fetchSender(), 'operator-a');
    } finally {
        global.fetch = realFetch;
    }
    return { sent, queue: (await store.all()) as unknown as Outcome['queue'] };
};

const SW_SRC = fs.readFileSync(path.resolve(__dirname, '../../../public/sw.js'), 'utf8');

const workerDrain: Drain = async (first) => {
    const queue = new Map<string, Record<string, unknown>>(
        [row('first', 1), row('second', 2)].map((r) => [r.id, r]),
    );
    const sent: string[] = [];
    const request = (result?: unknown) => {
        const rq: Record<string, unknown> = { result };
        queueMicrotask(() => (rq.onsuccess as (() => void) | undefined)?.());
        return rq;
    };
    // The receipt store shares these verbs; a receipt has no `url`.
    const store = {
        getAll: () => request([...queue.values()]),
        delete: (id: string) => { queue.delete(id); return request(); },
        put: (r: Record<string, unknown>) => { if (r.url) queue.set(r.id as string, r); return request(); },
        get: (id: string) => request(queue.get(id)),
    };
    const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => ({}),
        close: () => {},
        transaction: () => {
            const tx: Record<string, unknown> = { objectStore: () => store };
            queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            return tx;
        },
    };
    const self = {
        addEventListener: () => {},
        clients: { matchAll: async () => [{ postMessage: () => {} }] },
        registration: {},
    };
    const fetchImpl = async (url: string) => {
        if (String(url).includes('/api/offline/whoami')) {
            return {
                status: 200,
                ok: true,
                headers: { get: () => 'application/json' },
                json: async () => ({ userId: 'operator-a' }),
            };
        }
        sent.push(String(url));
        return respond(String(url).endsWith('/first') ? first : { status: 201, body: {} });
    };
    const factory = new Function(
        'self', 'indexedDB', 'caches', 'fetch', 'Response', 'URL', 'clients',
        `${SW_SRC}\n;return { flushOutbox };`,
    );
    const worker = factory(
        self,
        { databases: async () => [{ name: 'agri-offline' }], open: () => request(db) },
        { open: async () => ({}) },
        fetchImpl,
        class {},
        URL,
        self.clients,
    ) as { flushOutbox: () => Promise<void> };
    await worker.flushOutbox();
    return { sent, queue: [...queue.values()] };
};

describe.each<[string, Drain]>([
    ['the page drain', pageDrain],
    ['the service-worker drain', workerDrain],
])('%s', (_name, drain) => {
    it.each(['ROLE_PERMISSION_WITHHELD', 'TREATMENT_EDIT_NOT_PERMITTED', 'WRITE_FORBIDDEN_FOR_ROLE'])(
        'parks a 403 %s as refused and sends the rest',
        async (code) => {
            const out = await drain(coded(code));
            expect(out.sent).toEqual(['/api/t/acme/first', '/api/t/acme/second']);
            // Kept, with its status, for the person to read and discard.
            expect(out.queue).toHaveLength(1);
            expect(out.queue[0]).toMatchObject({ id: 'first', blocked: 'refused', refusedStatus: 403 });
        },
    );

    it.each([...SESSION_REFUSAL_CODES])('holds the whole queue on a 403 %s', async (code) => {
        const out = await drain(coded(code));
        expect(out.sent).toEqual(['/api/t/acme/first']);
        expect(out.queue).toHaveLength(2);
        expect(out.queue.find((i) => i.id === 'first')?.blocked).toBe('auth');
        expect(out.queue.find((i) => i.id === 'second')?.blocked).toBeUndefined();
    });

    it.each<[string, Answer]>([
        ['a 401', { status: 401, body: { error: 'Unauthorized' } }],
        ['a body that is not JSON', { status: 403 }],
        ['the Edge shape with no code', { status: 403, body: { error: 'no_tenant_access' } }],
        ['a null body', { status: 403, body: null }],
        ['an empty code', { status: 403, body: { error: { code: '' } } }],
        ['a code that is not a string', { status: 403, body: { error: { code: 7 } } }],
    ])('holds the whole queue on %s', async (_label, answer) => {
        const out = await drain(answer);
        expect(out.sent).toEqual(['/api/t/acme/first']);
        expect(out.queue).toHaveLength(2);
        expect(out.queue.find((i) => i.id === 'first')?.blocked).toBe('auth');
    });
});

it('an item an older build parked as `auth` stops coming back once it is refused', async () => {
    const store = new InMemoryOutboxStore();
    await store.add({ ...row('first', 1), blocked: 'auth' } as OutboxItem);
    expect(await unblockAuthParks(store, 'operator-a')).toBe(1);
    await flushOutbox(store, async () => ({
        ok: false, status: 403, refusalCode: readRefusalCode(coded('ROLE_PERMISSION_WITHHELD').body),
    }), 'operator-a');
    expect(await unblockAuthParks(store, 'operator-a')).toBe(0);
    expect((await store.all())[0].blocked).toBe('refused');
});
