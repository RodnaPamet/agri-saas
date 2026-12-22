'use client';

import { useMemo, useRef } from 'react';
import { newOutboxId } from '@/lib/offline/outbox';

/**
 * The `Idempotency-Key` for a form that records money or stock.
 *
 * `keyFor(url, body)` answers the same key while the same thing is being sent, so
 * pressing «Запази» again after a lost answer cannot record it twice. Change
 * the form and it is a new write with a new key; `done()` after a success makes
 * a second, deliberate, identical entry a new write as well.
 */
export function useWriteKey() {
    const last = useRef<{ text: string; key: string } | null>(null);
    return useMemo(
        () => ({
            keyFor(url: string, body: unknown): string {
                const text = `${url}\n${JSON.stringify(body)}`;
                if (last.current?.text !== text) last.current = { text, key: newOutboxId() };
                return last.current.key;
            },
            done(): void {
                last.current = null;
            },
        }),
        [],
    );
}
