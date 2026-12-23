/**
 * `/accept-terms` says the terms CHANGED to a person who accepted an older
 * version (#3846), and asks the plain way otherwise.
 */
import * as fs from 'fs';
import * as path from 'path';

const en = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'messages/en/app.json'), 'utf8'),
) as { acceptTerms: Record<string, string> };

const mockAuth = jest.fn();
const mockFindUnique = jest.fn();
jest.mock('@/auth', () => ({ auth: (...a: unknown[]) => mockAuth(...a) }));
jest.mock('@/lib/auth/suspension-page', () => ({ redirectIfSuspended: async () => undefined }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { user: { findUnique: (...a: unknown[]) => mockFindUnique(...a) } },
}));
jest.mock('next-intl/server', () => ({
    getTranslations: async () => (key: string) => {
        const v = en.acceptTerms[key];
        if (v === undefined) throw new Error(`missing key: acceptTerms.${key}`);
        return v;
    },
}));
jest.mock('next/navigation', () => ({
    redirect: (to: string) => {
        throw new Error(`redirect ${to}`);
    },
}));
jest.mock('@/app/account/security/HeldAccountExits', () => ({ HeldAccountExits: () => null }));
// Nothing is retired today (`RETIRED_TERMS_VERSIONS` is empty), so the page
// is exercised as it will be after the launch move: the first draft retired.
jest.mock('@/lib/legal/terms', () => {
    const actual = jest.requireActual('@/lib/legal/terms');
    return {
        ...actual,
        isTermsChange: (row: unknown) => actual.isTermsChange(row, ['2026-10-07-draft']),
    };
});
jest.mock('@/app/accept-terms/AcceptTermsForm', () => ({ AcceptTermsForm: () => 'ACCEPT_FORM' }));
// Stubs that leave a marker, so the test can say which ones the page mounted.
jest.mock('@/components/auth/RelayAccountNotice', () => ({ RelayAccountNotice: () => 'RELAY_NOTICE' }));
jest.mock('@/app/invite/accepted/OpenAccepted', () => ({ OpenAccepted: () => 'OPEN_ACCEPTED' }));

import { renderToStaticMarkup } from 'react-dom/server';
import AcceptTermsPage from '@/app/accept-terms/page';

async function render(): Promise<string> {
    const el = await AcceptTermsPage({ searchParams: Promise.resolve({}) });
    return renderToStaticMarkup(el as React.ReactElement);
}

beforeEach(() => {
    mockAuth.mockResolvedValue({ user: { id: 'u1', termsPending: true } });
});

describe('/accept-terms', () => {
    it('says the terms changed to somebody who accepted a retired version', async () => {
        mockFindUnique.mockResolvedValue({
            acceptedTermsAt: new Date('2026-01-01T00:00:00Z'),
            acceptedTermsVersion: '2026-10-07-draft',
        });
        const html = await render();
        expect(html).toContain(en.acceptTerms.changedTitle);
        expect(html).toContain(en.acceptTerms.changedWhy);
        expect(html).not.toContain(en.acceptTerms.why);
        // The held case keeps #3872's relay-address notice and the form.
        expect(html).toContain('RELAY_NOTICE');
        expect(html).toContain('ACCEPT_FORM');
    });

    it('asks the plain way when nothing was accepted', async () => {
        mockFindUnique.mockResolvedValue({ acceptedTermsAt: null, acceptedTermsVersion: null });
        const html = await render();
        expect(html).toContain(en.acceptTerms.title);
        expect(html).not.toContain(en.acceptTerms.changedTitle);
    });

    it('a failed read asks the plain way rather than failing the page', async () => {
        mockFindUnique.mockRejectedValue(new Error('db down'));
        const html = await render();
        expect(html).toContain(en.acceptTerms.title);
    });

    it('a session no longer held is opened, not asked (#3874), and reads nothing', async () => {
        mockAuth.mockResolvedValue({ user: { id: 'u1', termsPending: false } });
        mockFindUnique.mockClear();
        const html = await render();
        expect(html).toContain(en.acceptTerms.openTitle);
        expect(html).toContain('OPEN_ACCEPTED');
        expect(html).not.toContain('ACCEPT_FORM');
        expect(html).not.toContain(en.acceptTerms.changedTitle);
        expect(mockFindUnique).not.toHaveBeenCalled();
    });
});
