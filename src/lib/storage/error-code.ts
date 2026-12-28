/**
 * What a log line may carry about a failed storage call: `ENOENT`, `NoSuchKey`.
 *
 * Not the message. A filesystem error spells out the storage key, and a direct
 * message's key names its conversation.
 */
export function storageErrorCode(err: unknown): string {
    const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
    if (typeof code === 'string') return code;
    return typeof name === 'string' ? name : 'unknown';
}
