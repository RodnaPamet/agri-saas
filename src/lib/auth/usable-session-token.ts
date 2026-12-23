/**
 * May this session token be turned into another credential?
 *
 * `token.error` is how the `jwt` callback says the session must not be used. The
 * Edge reads it, but `/api/auth/**` is public to the Edge, so a route there that
 * mints something from a token has to ask for itself.
 */
import type { JWT } from 'next-auth/jwt';

export function isUsableSessionToken(token: JWT | null): token is JWT {
    return token !== null && !token.error;
}
