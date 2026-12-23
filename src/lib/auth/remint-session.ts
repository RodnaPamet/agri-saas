import { getCsrfToken } from 'next-auth/react';

/** Long enough for a weak signal, short enough that the caller can offer another try. */
const DEADLINE_MS = 20_000;

/**
 * Write the session cookie again with current claims, from the browser.
 *
 * What next-auth's `update()` does, without the `<SessionProvider>` this app
 * does not mount: a JSON POST to `/api/auth/session` runs the `jwt` callback
 * with `trigger === 'update'`, which re-reads the memberships and the farms
 * still owing a second factor.
 *
 * Resolves `false` when the cookie was not known to be rewritten. Never throws.
 */
export async function remintSession(): Promise<boolean> {
    try {
        const csrfToken = await getCsrfToken();
        if (!csrfToken) return false;
        const res = await fetch('/api/auth/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ csrfToken, data: {} }),
            signal: AbortSignal.timeout(DEADLINE_MS),
        });
        return res.ok;
    } catch {
        return false;
    }
}
