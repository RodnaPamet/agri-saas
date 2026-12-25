'use client';

import { useMemo, useRef } from 'react';
import { apiPost } from '@/lib/api-client';
import { newOutboxId } from '@/lib/offline/outbox';

/**
 * The `Idempotency-Key` for a form that records something new.
 *
 * `keyFor(url, body)` answers the same key while the same thing is being sent, so
 * pressing «Запази» again after a lost answer cannot record it twice. Change
 * the form and it is a new write with a new key; `done()` after a success makes
 * a second, deliberate, identical entry a new write as well.
 *
 * `sameWrite` is for a form that knows this send is still about the thing it
 * sent before: the key then stays while the body is corrected. If the lost send
 * was recorded, the server answers `IDEMPOTENCY_KEY_REUSED`, where a new key
 * would have recorded the correction beside it.
 *
 * `post(url, body)` is the whole of it for an ordinary create: it sends the key,
 * and forgets it once the server has answered for it.
 */
export function useWriteKey() {
    const last = useRef<{ text: string; key: string } | null>(null);
    return useMemo(() => {
        const keyFor = (url: string, body: unknown, sameWrite = false): string => {
            const text = `${url}\n${JSON.stringify(body)}`;
            if (last.current?.text !== text) {
                last.current = { text, key: (sameWrite && last.current?.key) || newOutboxId() };
            }
            return last.current.key;
        };
        const done = (): void => {
            last.current = null;
        };
        const post = async <T,>(url: string, body: unknown): Promise<T> => {
            try {
                const created = await apiPost<T>(url, body, undefined, {
                    headers: { 'Idempotency-Key': keyFor(url, body) },
                });
                done();
                return created;
            } catch (err) {
                // Recorded, then deleted by somebody: the next press is a new one.
                if ((err as { code?: unknown } | null)?.code === 'IDEMPOTENCY_KEY_REUSED') done();
                throw err;
            }
        };
        return { keyFor, done, post };
    }, []);
}
