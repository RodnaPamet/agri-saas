/**
 * Why the server refused a moderation action, in the moderator's language.
 *
 * A coded 4xx carries a `message` that `withApiErrorHandling` has already
 * localized from the `errors.<CODE>` catalogue, so it is a sentence the
 * moderator can act on ("That content is no longer there to remove."). A
 * console that collapsed every unrecognised refusal into "try again" would
 * hide the reason and invite a retry that cannot succeed.
 *
 * Returns null for anything that is not such a refusal — a network failure, a
 * 5xx, a body with no code — so the caller falls back to its generic copy.
 * Duck-typed rather than `instanceof ApiClientError` so it reads the same
 * shape the client throws and the tests reject with.
 */
export function refusalReason(err: unknown): string | null {
    if (!err || typeof err !== 'object') return null;
    const e = err as { code?: unknown; status?: unknown; message?: unknown };
    const coded = typeof e.code === 'string' && e.code !== '' && e.code !== 'UNKNOWN';
    const client = typeof e.status === 'number' && e.status >= 400 && e.status < 500;
    const said = typeof e.message === 'string' && e.message.trim() !== '';
    return coded && client && said ? (e.message as string) : null;
}
