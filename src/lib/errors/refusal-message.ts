/**
 * Why the server refused a write, in its own words, or null when it did not
 * refuse it: no connection, no answer, or a fault of its own. The messages of
 * those say nothing to a farmer, and the first two are in English.
 *
 * By shape, not `instanceof`: see `isOfflineError` in `@/lib/api-client`.
 */
export function refusalMessage(err: unknown): string | null {
    const e = (typeof err === 'object' && err !== null ? err : {}) as { code?: unknown; status?: unknown; message?: unknown };
    const refused = typeof e.status === 'number' && e.status >= 400 && e.status < 500 && typeof e.code === 'string' && e.code !== 'UNKNOWN';
    return refused && typeof e.message === 'string' ? e.message : null;
}
