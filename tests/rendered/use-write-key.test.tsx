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
