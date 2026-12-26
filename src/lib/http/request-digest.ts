import { createHash } from 'crypto';
import { canonicalJsonStringify } from '@/lib/audit/canonical-hash';

/**
 * What an `Idempotency-Key` was first sent WITH, in one short column.
 *
 * The key alone says "this is the same send". When it arrives with a different
 * body it is not, and answering with the first record tells the caller that a
 * delivery nobody recorded was recorded. So the digest is stored beside the key
 * and compared on every replay.
 *
 * Computed over the VALIDATED body, not the bytes: key order, unknown fields and
 * an omitted field spelled as `null` do not make a re-send a different request.
 * `kind` separates two routes that store their key in the same column.
 */
export function requestDigest(kind: string, body: Record<string, unknown>): string {
    return createHash('sha256').update(canonicalJsonStringify({ kind, body: dropAbsent(body) })).digest('hex');
}

function dropAbsent(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(dropAbsent);
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Date) return value.toISOString();
    return Object.fromEntries(
        Object.entries(value)
            .filter(([, v]) => v !== null && v !== undefined)
            .map(([k, v]) => [k, dropAbsent(v)]),
    );
}
