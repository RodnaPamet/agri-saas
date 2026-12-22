import type { NextRequest } from 'next/server';
import { codedBadRequest } from '@/lib/errors/types';

/**
 * The client's `Idempotency-Key`, or null when it sent none.
 *
 * Bounded before it reaches a WHERE clause: it is text the caller chose, used
 * as a lookup key, so it gets a length cap and a character allowlist. A key
 * that is not usable is REFUSED rather than ignored, because a caller that
 * sends one is relying on it.
 */
export function readIdempotencyKey(req: NextRequest): string | null {
    const raw = req.headers.get('Idempotency-Key');
    if (raw === null) return null;
    if (raw.length > 128 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
        throw codedBadRequest('IDEMPOTENCY_KEY_INVALID', 'That request key is not valid.');
    }
    return raw;
}
