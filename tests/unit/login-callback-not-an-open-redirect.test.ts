/**
 * P11.9 — `/login?callbackUrl=` must not send a freshly signed-in browser
 * off-site.
 *
 * Two halves. The resolver is EXECUTED against the shapes that leave an
 * origin, with same-origin controls (a resolver that always answered
 * `/tenants` would satisfy every refusal). And the page is held to calling
 * it: the defect was never the absence of a sanitiser in this repo — there
 * was a good one — but a page that read the raw query value instead.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { resolveLoginCallback, LOGIN_DEFAULT_DESTINATION } from '@/lib/auth/safe-redirect';

const ORIGIN = 'https://app.agrent.bg';

describe('resolveLoginCallback', () => {
    it.each([
        'https://evil.example/session-expired',
        'http://app.agrent.bg.evil.example/',
        '//evil.example/x',
        '/\\evil.example',
        '\\evil.example',
        '%2F%2Fevil.example',
        'javascript:alert(1)',
        'data:text/html,hi',
        'tenants',
    ])('refuses %s', (raw) => {
        expect(resolveLoginCallback(raw, ORIGIN)).toBe(LOGIN_DEFAULT_DESTINATION);
    });

    it('CONTROL — keeps a plain in-app path, query included', () => {
        expect(resolveLoginCallback('/t/acme/journal?x=1', ORIGIN)).toBe('/t/acme/journal?x=1');
        expect(resolveLoginCallback('/invite/abc', ORIGIN)).toBe('/invite/abc');
    });

    it('CONTROL — reduces a same-origin ABSOLUTE url (what NextAuth sends) to its path', () => {
        expect(resolveLoginCallback(`${ORIGIN}/t/acme/dashboard?a=b#h`, ORIGIN)).toBe('/t/acme/dashboard?a=b#h');
    });

    it('falls back to the default when nothing is named', () => {
        expect(resolveLoginCallback(null, ORIGIN)).toBe(LOGIN_DEFAULT_DESTINATION);
        expect(resolveLoginCallback('', ORIGIN)).toBe(LOGIN_DEFAULT_DESTINATION);
    });
});

describe('/login uses the resolver, never the raw query value', () => {
    const src = readFileSync(path.join(process.cwd(), 'src/app/login/page.tsx'), 'utf8');

    it('derives callbackUrl through resolveLoginCallback', () => {
        expect(src).toMatch(/const callbackUrl = resolveLoginCallback\(/);
    });

    it('does not read callbackUrl from the query anywhere else', () => {
        const reads = src.match(/searchParams\??\.get\(\s*['"]callbackUrl['"]\s*\)/g) ?? [];
        expect(reads).toHaveLength(1);
        expect(src).not.toMatch(/get\(\s*['"]callbackUrl['"]\s*\)\s*\|\|/);
    });
});
