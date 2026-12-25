/**
 * @jest-environment jsdom
 *
 * #921 — a REFUSED write and a QUEUED write must not share an observable.
 *
 * `submit` used to return `'queued'` for both, and the two have opposite
 * futures: a queued item is retried by every drain, while a 409-parked item is
 * skipped forever (`sync.ts` — `if (item.conflict) continue;`) until an
 * operator resolves it. `pending` is computed over `live`, which filters
 * conflicts out, so a parked write also leaves the count at zero.
 *
 * The journal edit modal read that single value as "fine, close" and showed
 * nothing — so an operator's correction to a БАБХ compliance record was
 * refused by the server, closed like a success, and left in a queue no journal
 * screen rendered and no drain would ever send. This file pins the distinction
 * at its source, plus the `If-Match` the resolution path re-sends.
 */
import { renderHook, act } from '@testing-library/react';

jest.mock('@/lib/offline/outbox', () => {
    const actual = jest.requireActual('@/lib/offline/outbox');
    const store = new actual.InMemoryOutboxStore();
    return { ...actual, getOutboxStore: () => store, __store: store };
});

import * as outbox from '@/lib/offline/outbox';
import { HarvestLotExistsError } from '@/lib/offline/harvest-lot-exists';
import { useOfflineSync } from '@/lib/offline/use-offline-sync';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const store: any = (outbox as any).__store;

function setOnline(value: boolean) {
    Object.defineProperty(window.navigator, 'onLine', { value, configurable: true });
}

/** The real envelope: withApiErrorHandling nests details under `error`. */
function staleBody(currentVersion: number) {
    return { error: { code: 'STALE_DATA', message: 'changed', details: { currentVersion, expectedVersion: 3 } } };
}

const EDIT = { url: '/api/t/x/journal/e1', method: 'PATCH' as const, body: { title: 'corrected rate' }, label: 'edit', ifMatch: 3 };

describe('#921 — a 409 is reported as a conflict, never as queued', () => {
    beforeEach(() => {
        store.items = [];
        setOnline(true);
    });

    it('an online 409 resolves "conflict" — NOT "queued"', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (global as any).fetch = jest.fn(async () => ({
            ok: false,
            status: 409,
            json: async () => staleBody(4),
        }));

        const { result } = renderHook(() => useOfflineSync());
        let outcome: string | undefined;
        await act(async () => {
            outcome = await result.current.submit(EDIT);
        });

        expect(outcome).toBe('conflict');
        expect(outcome).not.toBe('queued');
    });

    // CONTROL. Without this, a build where submit always answered 'conflict'
    // would satisfy the assertion above — the suite must be able to tell the
    // refusal apart from the ordinary success, not just recognise one string.
    it('CONTROL: an online 2xx still resolves "sent"', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200 }));

        const { result } = renderHook(() => useOfflineSync());
        let outcome: string | undefined;
        await act(async () => {
            outcome = await result.current.submit(EDIT);
        });

        expect(outcome).toBe('sent');
    });

    // CONTROL. The genuine offline queue must keep saying 'queued', or the fix
    // would have broken the case #919 existed to enable.
    it('CONTROL: an offline submit still resolves "queued" and is retryable', async () => {
        setOnline(false);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (global as any).fetch = jest.fn(async () => {
            throw new TypeError('Load failed');
        });

        const { result } = renderHook(() => useOfflineSync());
        let outcome: string | undefined;
        await act(async () => {
            outcome = await result.current.submit(EDIT);
        });

        expect(outcome).toBe('queued');
        const items = await store.all();
        expect(items).toHaveLength(1);
        // Retryable precisely because it is NOT parked.
        expect(items[0].conflict).toBeUndefined();
    });

    it('the parked conflict is invisible to `pending` — which is why the return value has to say so', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (global as any).fetch = jest.fn(async () => ({
            ok: false,
            status: 409,
            json: async () => staleBody(4),
        }));

        const { result } = renderHook(() => useOfflineSync());
        await act(async () => {
            await result.current.submit(EDIT);
        });

        // The write is on the device...
        expect(await store.all()).toHaveLength(1);
        // ...and every count an operator can see reads zero.
        expect(result.current.pending).toBe(0);
        // Only `conflicts` carries it, which is what the banner renders.
        expect(result.current.conflicts).toHaveLength(1);
    });
});

describe('#921 — keep-mine re-sends the server version from the REAL 409 envelope', () => {
    beforeEach(() => {
        store.items = [];
        setOnline(true);
    });

    it('reads currentVersion from error.details, so the retry carries If-Match', async () => {
        const item = await outbox.enqueue(store, EDIT);
        await store.update({ ...item, conflict: { status: 409, server: staleBody(9) } });

        // Declare the parameters: a zero-arg jest.fn types `mock.calls` as
        // `[]`, so reading calls[0][1] is a type error — and the assertion
        // that matters here is about the second argument.
        const fetchMock = jest.fn(async (_url: string, _init: RequestInit) => ({ ok: true, status: 200 }));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (global as any).fetch = fetchMock;

        const { result } = renderHook(() => useOfflineSync());
        await act(async () => {
            await result.current.resolveConflict(item.id, 'keep-mine');
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
        // Reading `server.currentVersion` (one level too shallow) yields
        // undefined, and the header is then omitted entirely — a blind
        // overwrite that also clobbers any edit landing in between.
        expect(init.headers['If-Match']).toBe('9');
    });

    // CONTROL: the flat shape a future unwrapped endpoint might answer.
    it('CONTROL: a flat { currentVersion } body still resolves', async () => {
        const item = await outbox.enqueue(store, EDIT);
        await store.update({ ...item, conflict: { status: 409, server: { currentVersion: 12 } } });

        // Declare the parameters: a zero-arg jest.fn types `mock.calls` as
        // `[]`, so reading calls[0][1] is a type error — and the assertion
        // that matters here is about the second argument.
        const fetchMock = jest.fn(async (_url: string, _init: RequestInit) => ({ ok: true, status: 200 }));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (global as any).fetch = fetchMock;

        const { result } = renderHook(() => useOfflineSync());
        await act(async () => {
            await result.current.resolveConflict(item.id, 'keep-mine');
        });

        const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
        expect(init.headers['If-Match']).toBe('12');
    });
});

/**
 * A harvest that has its lot is not a stale write. Parked as one, «keep mine»
 * re-sent the same harvest without If-Match and was refused every time, and the
 * only way out threw away every other correction in the edit.
 */
describe('a harvest whose lot exists already', () => {
    const HARVEST_EDIT = { ...EDIT, body: { title: 'corrected', harvest: { itemId: 'wheat', quantity: 4000 } } };
    const lotExists = {
        error: {
            code: 'JOURNAL_HARVEST_LOT_EXISTS',
            message: 'This harvest already has a lot in stock.',
            details: { lotId: 'lot-1', lotCode: 'WHEAT-1', currentVersion: 5 },
        },
    };
    /** The server's rule: a harvest is refused, a wrong version is stale, the rest lands. */
    const server = (currentVersion: number) =>
        jest.fn(async (_url: string, init: RequestInit) => {
            const sent = (init.headers as Record<string, string>)['If-Match'];
            if (sent !== undefined && sent !== String(currentVersion)) {
                return { ok: false, status: 409, json: async () => staleBody(currentVersion) };
            }
            return 'harvest' in JSON.parse(init.body as string)
                ? { ok: false, status: 409, json: async () => lotExists }
                : { ok: true, status: 200 };
        });
    const use = (mock: jest.Mock) => {
        global.fetch = mock as never;
        return mock;
    };
    beforeEach(() => {
        store.items = [];
        setOnline(true);
    });

    it('while the form is open, is thrown with the server’s sentence and parks nothing', async () => {
        use(server(3));
        const { result } = renderHook(() => useOfflineSync());
        let thrown: unknown;
        await act(async () => {
            thrown = await result.current.submit(HARVEST_EDIT).catch((e) => e);
        });
        expect(thrown).toBeInstanceOf(HarvestLotExistsError);
        expect(thrown).toMatchObject({ message: 'This harvest already has a lot in stock.', lotCode: 'WHEAT-1' });
        expect(await store.all()).toEqual([]);
    });

    it('«keep mine» on a queued one ends: first the newer version, then the rest without the harvest', async () => {
        const item = await outbox.enqueue(store, HARVEST_EDIT);
        await store.update({ ...item, conflict: { status: 409, server: staleBody(5) } });
        const sent = use(server(5));
        const { result } = renderHook(() => useOfflineSync());
        const keep = () => act(async () => result.current.resolveConflict(item.id, 'keep-mine'));

        await keep();
        expect(result.current.conflicts[0].conflict?.server).toEqual(lotExists);
        await keep();
        expect(await store.all()).toEqual([]);
        expect(sent).toHaveBeenCalledTimes(2);
        const last = sent.mock.calls[1][1] as RequestInit;
        expect(JSON.parse(last.body as string)).toEqual({ title: 'corrected' });
        expect((last.headers as Record<string, string>)['If-Match']).toBe('5');
    });

    it('CONTROL: «keep mine» on an ordinary conflict still sends the harvest', async () => {
        const item = await outbox.enqueue(store, HARVEST_EDIT);
        await store.update({ ...item, conflict: { status: 409, server: staleBody(5) } });
        const sent = use(jest.fn(async (_url: string, _init: RequestInit) => ({ ok: true, status: 200 })));
        const { result } = renderHook(() => useOfflineSync());
        await act(async () => result.current.resolveConflict(item.id, 'keep-mine'));
        expect(JSON.parse(sent.mock.calls[0][1].body as string)).toHaveProperty('harvest');
    });

    it('the same harvest filled in twice offline is one queued write, with the later figures', async () => {
        setOnline(false);
        const { result } = renderHook(() => useOfflineSync());
        const target = { supersedes: 'journal-harvest:e1' as const };
        for (const quantity of [4000, 4200]) {
            await act(async () => {
                await result.current.submit({ ...HARVEST_EDIT, ...target, body: { harvest: { itemId: 'wheat', quantity } } });
            });
        }
        const queued = await store.all();
        expect(queued.map((i: { body: unknown }) => i.body)).toEqual([{ harvest: { itemId: 'wheat', quantity: 4200 } }]);
    });
});
