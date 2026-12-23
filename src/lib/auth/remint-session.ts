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
 * One deadline covers both requests, so a connection that never answers ends in
 * `false` rather than in a caller that waits for ever. Never throws.
 *
 * `false` means the server did not answer the refresh. `true` means it did, NOT
 * that the cookie was rewritten: next-auth answers `200 {}` and clears the
 * cookie when the `jwt` callback fails. The caller goes on either way, and the
 * Edge then sends a person with no session to `/login`, which keeps where they
 * were going. Trying again could not succeed there.
 */
export async function remintSession(): Promise<boolean> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
        timer = setTimeout(() => {
            abort.abort();
            resolve(false);
        }, DEADLINE_MS);
    });
    try {
        // Raced, because `getCsrfToken` takes no signal.
        return await Promise.race([refresh(abort.signal), deadline]);
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

async function refresh(signal: AbortSignal): Promise<boolean> {
    const csrfToken = await getCsrfToken();
    if (!csrfToken || signal.aborted) return false;
    const res = await fetch('/api/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csrfToken, data: {} }),
        signal,
    });
    return res.ok;
}
