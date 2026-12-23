/** «Регистрация» on `/login`: where it leads, and when it is not offered. */
import { registerHref, wizardNext, wizardPath } from '@/lib/auth/registration-path';
import { resolveLoginCallback } from '@/lib/auth/safe-redirect';
import { holdPage } from '@/app/start/hold-pages';

const ORIGIN = 'https://app.agrent.bg';
const from = (raw: string | null) => registerHref(resolveLoginCallback(raw, ORIGIN));

describe('the registration link', () => {
    it.each(['/api/auth/native/complete', `${ORIGIN}/api/auth/native/complete`])(
        'is not offered while the phone waits for its sign-in (%s)',
        (raw) => expect(from(raw)).toBeNull(),
    );

    it('marks the visit as a sign-in', () => {
        expect(from(null)).toBe('/start?signin=1');
        expect(from('/tenants')).toBe('/start?signin=1');
    });

    it('carries where the person was going, and the wizard reads it back', () => {
        const going = '/api/invites/abc/accept-redirect?x=1&y=2';
        const href = from(going)!;
        expect(wizardNext(new URL(href, ORIGIN).searchParams.get('next'))).toBe(going);
        // Through a hold page and back as well.
        const hold = new URL(holdPage('TERMS_ACCEPTANCE_REQUIRED', wizardPath(going)), ORIGIN);
        expect(hold.searchParams.get('next')).toBe(href);
    });

    it('does not nest the wizard inside itself after a provider that failed', () => {
        expect(from(`${ORIGIN}/start?signin=1&next=%2Fshare`)).toBe('/start?signin=1&next=%2Fshare');
        expect(wizardNext('/start?signin=1')).toBeNull();
    });

    it.each(['https://evil.example', '//evil.example', '/tenants', '/', undefined, ['/a', '/b']])(
        'reads %j as nowhere',
        (raw) => expect(wizardNext(raw)).toBeNull(),
    );
});
