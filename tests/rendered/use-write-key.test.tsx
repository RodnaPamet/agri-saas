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

it('is a key the server accepts', () => {
    const { result } = renderHook(() => useWriteKey());
    expect(result.current.keyFor('/a', {})).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
});
