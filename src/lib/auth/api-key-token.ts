/**
 * The API-key token FORMAT — and nothing else.
 *
 * ## Why this is its own module
 *
 * `src/middleware.ts` runs on the Edge and has to answer one question before
 * any database exists: "is this bearer an API key?". The answer is a string
 * prefix test, but the prefix used to live in `api-key-auth.ts`, which imports
 * `@/lib/prisma` — so asking the question from the Edge would have pulled the
 * Prisma client into the Edge bundle.
 *
 * So the format is split out here, dependency-free, for the same reason
 * `api-key-availability.ts` is: an Edge module and a `'use client'` page must
 * both be able to import a constant without importing a database.
 *
 * `api-key-auth.ts` re-exports both symbols, so there is exactly ONE
 * definition of what an API key looks like and existing importers are
 * unaffected.
 */

/**
 * Prefix every tenant API key carries.
 *
 * Load-bearing in two places that must agree: the Edge carve-out uses it to
 * decide whether to let a request through unauthenticated, and `verifyApiKey`
 * uses it to reject a malformed token before hashing. If they ever disagreed,
 * a token shape could be admitted at the Edge and refused at the handler — or,
 * far worse, admitted and then not recognised as needing verification.
 */
export const API_KEY_PREFIX = 'iflk_';

/**
 * Does this bearer token look like an API key?
 *
 * A FORMAT test, not a validity test. It says only that the token should be
 * routed to API-key verification rather than JWT decoding; whether the key
 * exists, is revoked, or has expired is `verifyApiKey`'s answer.
 */
export function isApiKeyToken(token: string): boolean {
    return token.startsWith(API_KEY_PREFIX);
}

/**
 * What an `Authorization` header says about API keys.
 *
 *   none       no API key here; some other credential, or nothing
 *   key        exactly one well-formed key, in `token`
 *   malformed  it announces a key and is not one
 */
export type ApiKeyHeader =
    | { kind: 'none' }
    | { kind: 'key'; token: string }
    | { kind: 'malformed' };

/**
 * The ONE reading of an `Authorization` header as an API key.
 *
 * The Edge and the handler both have to answer "is this an API-key request?",
 * and the Edge steps aside when the answer is yes. They used to answer it with
 * two parsers that disagreed about spacing and case, so a request could be a
 * key to one and not to the other. Both call this now.
 *
 * `malformed` is its own answer rather than a kind of `none` for the same
 * reason: a request that announced a key must be REFUSED as a key, never
 * re-read as whatever other credential came with it.
 */
export function parseApiKeyHeader(header: string | null | undefined): ApiKeyHeader {
    const value = header?.trim();
    if (!value || !/^bearer\s+iflk_/i.test(value)) return { kind: 'none' };
    const token = /^bearer\s+(iflk_[^\s,]+)$/i.exec(value)?.[1];
    // Re-tested case-sensitively: the scheme is case-insensitive (RFC 9110),
    // the prefix is not.
    return token && isApiKeyToken(token) ? { kind: 'key', token } : { kind: 'malformed' };
}
