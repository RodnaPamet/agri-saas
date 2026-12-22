/**
 * `hasSessionCookie` answers by cookie NAME, for surfaces that only decide
 * whether to offer something to a signed-in person.
 */
import { hasSessionCookie } from '@/lib/auth/session-cookie-present';

describe('hasSessionCookie', () => {
    it.each([
        'next-auth.session-token',
        '__Secure-next-auth.session-token',
        '__Host-next-auth.session-token',
        'next-auth.session-token.0',
        '__Secure-next-auth.session-token.3',
        'authjs.session-token',
        '__Secure-authjs.session-token.1',
    ])('counts %s', (name) => {
        expect(hasSessionCookie(['NEXT_LOCALE', name])).toBe(true);
    });

    it.each([
        'next-auth.csrf-token',
        '__Host-next-auth.csrf-token',
        'next-auth.callback-url',
        'next-auth.session-token-old',
        'x-next-auth.session-token',
        'next-auth.session-token.x',
        'mfa-cleared',
    ])('does not count %s', (name) => {
        expect(hasSessionCookie([name])).toBe(false);
    });

    it('an empty jar is signed out', () => {
        expect(hasSessionCookie([])).toBe(false);
    });
});
