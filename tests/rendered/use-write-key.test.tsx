/**
 * The key a money or stock form sends: the same for a re-send of the same
 * thing, new for anything else.
 */
import { renderHook } from '@testing-library/react';
import { useWriteKey } from '@/lib/hooks/use-write-key';

it('repeats for the same send, and changes with the body, the target or a success', () => {
    const { result, rerender } = renderHook(() => useWriteKey());
    const first = result.current.keyFor('/a', { amount: 5 });
    rerender();
    expect(result.current.keyFor('/a', { amount: 5 })).toBe(first);

    const corrected = result.current.keyFor('/a', { amount: 6 });
    expect(corrected).not.toBe(first);
    expect(result.current.keyFor('/b', { amount: 6 })).not.toBe(corrected);

    const again = result.current.keyFor('/a', { amount: 5 });
    result.current.done();
    // Recorded. The same figures entered again are a second payment.
    expect(result.current.keyFor('/a', { amount: 5 })).not.toBe(again);
});

it('stays the key of one write while its form is corrected, until it is recorded', () => {
    const { result } = renderHook(() => useWriteKey());
    const first = result.current.keyFor('/a', { amount: 5 });
    expect(result.current.keyFor('/a', { amount: 6 }, true)).toBe(first);
    // What was sent last is what a re-send is compared with.
    expect(result.current.keyFor('/a', { amount: 6 })).toBe(first);
    result.current.done();
    expect(result.current.keyFor('/a', { amount: 6 }, true)).not.toBe(first);
});

it('is a key the server accepts', () => {
    const { result } = renderHook(() => useWriteKey());
    expect(result.current.keyFor('/a', {})).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
});

describe('post', () => {
    const fetchMock = jest.fn();
    const keys = () => fetchMock.mock.calls.map(([, init]) => (init.headers as Record<string, string>)['Idempotency-Key']);
    const answer = (status: number, body: unknown) => ({
        ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body),
    });
    const realFetch = global.fetch;

    beforeEach(() => {
        fetchMock.mockReset();
        global.fetch = fetchMock;
    });
    afterEach(() => {
        global.fetch = realFetch;
    });

    it('repeats its key after a lost answer, and starts a new one after a recorded one', async () => {
        const { result } = renderHook(() => useWriteKey());
        fetchMock
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))
            .mockResolvedValueOnce(answer(201, { id: 'a' }))
            .mockResolvedValueOnce(answer(201, { id: 'b' }));

        await expect(result.current.post('/a', { name: 'x' })).rejects.toThrow();
        await expect(result.current.post('/a', { name: 'x' })).resolves.toEqual({ id: 'a' });
        await expect(result.current.post('/a', { name: 'x' })).resolves.toEqual({ id: 'b' });

        const [lost, sentAgain, second] = keys();
        expect(sentAgain).toBe(lost);
        expect(second).not.toBe(lost);
    });

    it('does not stay stuck on a key whose record was deleted', async () => {
        const { result } = renderHook(() => useWriteKey());
        fetchMock
            .mockResolvedValueOnce(answer(409, { error: { code: 'IDEMPOTENCY_KEY_REUSED', message: 'used' } }))
            .mockResolvedValueOnce(answer(201, { id: 'c' }));

        await expect(result.current.post('/a', { name: 'x' })).rejects.toThrow();
        await expect(result.current.post('/a', { name: 'x' })).resolves.toEqual({ id: 'c' });
        const [used, fresh] = keys();
        expect(fresh).not.toBe(used);
    });
});
