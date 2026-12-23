import { LOGIN_DEFAULT_DESTINATION, sanitizeRedirectPath } from './safe-redirect';

/**
 * The paths between `/login` and the registration wizard.
 *
 * `signin=1` marks a visit that came through signing in: from `/login`, or back
 * from Google or Apple. The wizard asks such a visitor for a farm only when they
 * belong to none. Without it, `/start` opened by a signed-in person is the "add
 * another farm" way in.
 */
export function wizardPath(next: string | null): string {
    return next ? `/start?signin=1&next=${encodeURIComponent(next)}` : '/start?signin=1';
}

/**
 * Where «Регистрация» on `/login` leads, given where that page would go after
 * signing in (`resolveLoginCallback`'s answer).
 *
 * `null` during the phone's sign-in hand-off: the app is waiting for this
 * browser sheet to come back with a code, and the wizard would end on the web.
 * Signing in with Google there creates the account, and the app has its own
 * wizard.
 */
export function registerHref(destination: string): string | null {
    if (/^\/api\/auth\/native(\/|$)/.test(destination)) return null;
    // A provider that failed sends the wizard's own address back to `/login`.
    if (/^\/start(\?|$)/.test(destination)) return destination;
    return wizardPath(destination === LOGIN_DEFAULT_DESTINATION ? null : destination);
}

/** `next` as the wizard read it from its query, or null when it names nowhere. */
export function wizardNext(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const path = sanitizeRedirectPath(raw);
    return path === '/' || path === LOGIN_DEFAULT_DESTINATION || /^\/start(\?|$)/.test(path) ? null : path;
}
