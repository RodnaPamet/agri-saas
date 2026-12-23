/**
 * Is this NextAuth request a guess at a PASSWORD? (#3869)
 *
 * The one question that decides whether a request keeps the tight, locking
 * per-address limit. Asked by the Edge limiter (from the path) and by the
 * NextAuth route (from its parsed segments).
 *
 * It fails toward "yes": a callback for a provider not named here counts as a
 * password. So a new provider added without touching this file is limited too
 * tightly, never too loosely. NextAuth matches provider ids exactly, so an id
 * written in another case or encoding names no provider and guesses nothing.
 *
 * No imports: both runtimes load it.
 */
const PASSWORDLESS_CALLBACKS: ReadonlySet<string> = new Set([
    'google',
    'apple',
    'microsoft-entra-id',
    // Credentials-TYPED in NextAuth, but what it checks is a signature over a
    // single-use challenge. There is nothing to guess.
    'passkey',
]);

export function isPasswordAttempt(
    method: string,
    segments: readonly (string | undefined)[],
): boolean {
    const [action, provider] = segments;
    if (method !== 'POST' || action !== 'callback') return false;
    return !provider || !PASSWORDLESS_CALLBACKS.has(provider);
}
