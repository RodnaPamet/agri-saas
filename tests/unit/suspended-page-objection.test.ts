/**
 * The suspended screen says where the reason went and how to object (#3863),
 * and a suspended person can actually open it.
 *
 * The page is RENDERED with the real catalogues, because the sentence is
 * chosen from configuration: a published address, a reply that a person reads,
 * or neither. An earlier version promised a reply nobody would have read, so
 * the third state matters as much as the first.
 */
import { NextRequest } from 'next/server';
import { createTranslator } from 'next-intl';

import { readCatalogue } from '../helpers/catalogue';

const ADDRESS = 'dsa-point@example.test';
const PRIVACY = 'privacy-point@example.test';

type Locale = 'bg' | 'en';

async function renderPage(locale: Locale, env: Record<string, string>): Promise<string> {
    jest.resetModules();
    jest.doMock('next-intl/server', () => ({
        getTranslations: async (namespace: string) =>
            createTranslator({ locale, messages: readCatalogue(locale), namespace: namespace as never }),
    }));
    jest.doMock('@/env', () => ({ env }));
    jest.doMock('@/auth', () => ({ auth: async () => ({ user: { id: 'u-1' } }) }));
    jest.doMock('@/components/auth/SignOutButton', () => ({ SignOutButton: () => null }));
    jest.doMock('@/app/suspended/CancelErasure', () => ({ CancelErasure: () => null }));
    jest.doMock('@/app-layer/usecases/account-erasure', () => ({
        getAccountDeletionState: async () => null,
    }));
    jest.doMock('@/app-layer/usecases/erasure-cancel-codes', () => ({
        listFarmsOwingCodeToCancel: async () => [],
    }));
    const { default: SuspendedPage } = await import('@/app/suspended/page');
    const { renderToStaticMarkup } = await import('react-dom/server');
    return renderToStaticMarkup((await SuspendedPage()) as React.ReactElement);
}

describe('what /suspended tells the person', () => {
    const suspended = (locale: Locale) =>
        (readCatalogue(locale) as unknown as { suspended: Record<string, string> }).suspended;

    it.each(['bg', 'en'] as const)('%s: names the configured DSA address and links the contact page', async (locale) => {
        const html = await renderPage(locale, { DSA_CONTACT_EMAIL: ADDRESS, PRIVACY_CONTACT_EMAIL: PRIVACY });
        expect(html).toContain(suspended(locale).reasonByEmail);
        expect(html).toContain(`href="mailto:${ADDRESS}"`);
        expect(html).toContain('href="/dsa-contact"');
        expect(html).not.toContain(PRIVACY);
        // The placeholder and the tag were resolved rather than printed.
        expect(html).not.toMatch(/\{address\}|&lt;mail&gt;/);
    });

    it.each(['bg', 'en'] as const)('%s: with no DSA address, asks for a reply to the message we sent', async (locale) => {
        const html = await renderPage(locale, { PRIVACY_CONTACT_EMAIL: PRIVACY });
        expect(html).toContain(suspended(locale).objectReply);
        expect(html).not.toContain('mailto:');
        // That page would say no address is configured.
        expect(html).not.toContain('/dsa-contact');
    });

    it.each(['bg', 'en'] as const)('%s: with nothing configured, invites no reply nobody would read', async (locale) => {
        const html = await renderPage(locale, {});
        expect(html).toContain(suspended(locale).reasonByEmail);
        expect(html).toContain(suspended(locale).objectNone);
        expect(html).not.toContain(suspended(locale).objectReply);
        expect(html).not.toContain('mailto:');
    });
});

/**
 * Signing in still works for a suspended account, and `/suspended` is where
 * every page sends it. A hold applied at the Edge first (second factor, access
 * key, terms, age) or the machine operator's lockdown would send the person to
 * a page that sends them straight back, so none may apply to this path.
 */
describe('the Edge lets every kind of signed-in session open /suspended', () => {
    const getToken = jest.fn();
    let middleware: (req: NextRequest) => Promise<Response>;

    beforeAll(async () => {
        jest.resetModules();
        jest.dontMock('@/env');
        jest.dontMock('@/auth');
        process.env.RATE_LIMIT_MODE = 'memory';
        jest.doMock('next-auth/jwt', () => ({ getToken: (...a: unknown[]) => getToken(...a) }));
        middleware = (await import('@/middleware')).default as unknown as typeof middleware;
    });

    const token = (over: Record<string, unknown> = {}) => ({
        sub: 'usr_1', userId: 'usr_1', tenantId: 'tnt_1', tenantSlug: 'acme-corp', role: 'ADMIN',
        memberships: [{ slug: 'acme-corp', role: 'ADMIN', tenantId: 'tnt_1' }],
        ...over,
    });
    const open = (path: string) => middleware(new NextRequest(`http://localhost:3000${path}`));

    it.each<[string, Record<string, unknown>]>([
        ['an ordinary session', {}],
        ['one that owes a second factor', { mfaPending: true, mfaPendingTenantIds: ['tnt_1'], mfaOwingSlug: 'acme-corp' }],
        ['one without an access key', { accessPending: true }],
        ['one that has not accepted the terms', { termsPending: true }],
        ['one that has not confirmed their age', { agePending: true }],
        ['a machine operator', { role: 'MECHANISATOR', memberships: [{ slug: 'acme-corp', role: 'MECHANISATOR', tenantId: 'tnt_1' }] }],
        ['somebody with no farm', { tenantId: null, tenantSlug: null, memberships: [] }],
    ])('%s', async (_name, over) => {
        getToken.mockResolvedValue(token(over));
        expect((await open('/suspended')).headers.get('location')).toBeNull();
    });

    it('CONTROL: the same holds do stop a session on another page', async () => {
        getToken.mockResolvedValue(token({ termsPending: true }));
        expect((await open('/account/security')).headers.get('location')).toContain('/accept-terms');
    });

    it('signed out, it returns here after signing in', async () => {
        getToken.mockResolvedValue(null);
        const to = new URL((await open('/suspended')).headers.get('location')!);
        expect(to.pathname).toBe('/login');
        expect(to.searchParams.get('next')).toBe('/suspended');
    });

    it('the contact page it links is open to anybody', async () => {
        getToken.mockResolvedValue(null);
        expect((await open('/dsa-contact')).headers.get('location')).toBeNull();
    });
});
