/**
 * P11.9 — `/login` honours `?next=`, not only `?callbackUrl=`.
 *
 * Five places send a signed-out browser to `/login?next=…` —
 * `buildLoginRedirect` in `src/lib/auth/guard.ts`, `/share`, and the three
 * `/account` pages — and the page read only `callbackUrl`, so every one of
 * them landed on `/tenants` after sign-in instead of where the person was
 * going (a shared photo was dropped on the way).
 *
 * The page is a client component behind `useSearchParams`, so the source is
 * pinned here and the SAME expression is executed against a real
 * `URLSearchParams`: a `next` value goes through `resolveLoginCallback`, so
 * it gets exactly the off-site refusal `callbackUrl` gets.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { resolveLoginCallback, LOGIN_DEFAULT_DESTINATION } from '@/lib/auth/safe-redirect';
import { blankNonCode } from '../helpers/blank-non-code';

const ORIGIN = 'https://app.agrent.bg';
// Comments blanked, so a docblock naming the expression cannot satisfy the pin.
const src = blankNonCode(readFileSync(path.join(process.cwd(), 'src/app/login/page.tsx'), 'utf8'));

/** The page's own derivation, run against a query string. */
function derive(query: string): string {
    const searchParams = new URLSearchParams(query);
    return resolveLoginCallback(searchParams.get('callbackUrl') ?? searchParams.get('next'), ORIGIN);
}

describe('/login reads ?next=', () => {
    it('the page falls back from callbackUrl to next, through the resolver', () => {
        expect(src).toMatch(
            /resolveLoginCallback\(\s*searchParams\?\.get\('callbackUrl'\)\s*\?\?\s*searchParams\?\.get\('next'\)\s*,/,
        );
    });

    it('reads next exactly once, and only inside the resolver call', () => {
        const reads = src.match(/searchParams\??\.get\(\s*['"]next['"]\s*\)/g) ?? [];
        expect(reads).toHaveLength(1);
    });

    it.each([
        ['next=%2Fshare', '/share'],
        ['next=/account/security', '/account/security'],
        ['next=%2Ft%2Facme%2Fjournal%3Fx%3D1', '/t/acme/journal?x=1'],
    ])('%s → %s', (query, expected) => {
        expect(derive(query)).toBe(expected);
    });

    it('callbackUrl wins when both are present', () => {
        expect(derive('callbackUrl=%2Ftenants&next=%2Fshare')).toBe('/tenants');
    });

    it.each(['next=https%3A%2F%2Fevil.example', 'next=%2F%2Fevil.example', 'next=%2F%5Cevil.example'])(
        'an off-site next is refused like an off-site callbackUrl: %s',
        (query) => {
            expect(derive(query)).toBe(LOGIN_DEFAULT_DESTINATION);
        },
    );
});
