/**
 * The farm's code-setup page.
 *
 * #3798 — «Remove». A machine operator may reach this page to present or set
 * up a code, and nothing else: removing one is refused for them, so the page
 * does not offer it. For anybody, a removal the server refuses says so, rather
 * than closing the dialog on nothing.
 *
 * A first enrolment. Once a code is verified, a farm with a code policy owes
 * one from this session, and the cookie does not know it yet, so the next
 * in-app navigation would be refused. The page goes to the code page by a full
 * load instead of staying on its status card.
 */
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setViewport, restoreViewport } from './viewport';

let role = 'EDITOR';
let deleteStatus = 200;
let policy = 'OPTIONAL';
let verified = true;
let search = '';
const goToFullPage = jest.fn();
const calls: Array<{ url: string; method: string }> = [];

jest.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(search),
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), refresh: jest.fn() }),
    usePathname: () => '/t/farm/security/mfa',
}));
jest.mock('next-intl', () => ({ useTranslations: (ns: string) => (k: string) => `${ns}.${k}` }));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/farm${p}`,
    useTenantContext: () => ({ role, tenantId: 't-farm' }),
    useTenantHref: () => (p: string) => `/t/farm${p}`,
}));
jest.mock('@/lib/navigation/full-page', () => ({ goToFullPage: (url: string) => goToFullPage(url) }));
jest.mock('@/components/ui/qr-code', () => ({ QrCode: () => null }));
jest.mock('@/lib/i18n/use-date-format', () => ({ useDateFormat: () => ({ formatDate: () => '2026-12-22' }) }));
jest.mock('@/components/ui/hooks/use-toast', () => ({
    __esModule: true,
    useToast: () => ({ success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() }),
}));

import UserMfaPage from '@/app/t/[tenantSlug]/(app)/security/mfa/page';

beforeEach(() => {
    role = 'EDITOR';
    deleteStatus = 200;
    policy = 'OPTIONAL';
    verified = true;
    search = '';
    goToFullPage.mockReset();
    calls.length = 0;
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ url: String(url), method });
        if (method === 'DELETE') {
            return { ok: deleteStatus === 200, status: deleteStatus, json: async () => ({}) } as Response;
        }
        if (String(url).endsWith('/enroll/start')) {
            return {
                ok: true, status: 200,
                json: async () => ({ otpauthUrl: 'otpauth://totp/x?secret=ABC', secret: 'ABC', enrollmentId: 'e1' }),
            } as Response;
        }
        if (String(url).endsWith('/enroll/verify')) {
            return { ok: true, status: 200, json: async () => ({ success: true, enrollmentId: 'e1' }) } as Response;
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({
                isEnrolled: verified, isVerified: verified, enrolledAt: null, verifiedAt: null,
                tenantMfaPolicy: policy, mfaRequired: policy === 'REQUIRED', secondFactorOwed: false,
            }),
        } as Response;
    }) as typeof fetch;
});
afterEach(restoreViewport);

describe.each(['mobile', 'desktop'] as const)('%s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('offers «Remove» to a member', async () => {
        render(<UserMfaPage />);
        expect(await screen.findByRole('button', { name: /mfa\.removeMfa/ })).toBeInTheDocument();
    });

    it('does not offer «Remove» to a machine operator', async () => {
        role = 'MECHANISATOR';
        render(<UserMfaPage />);
        // Control: the status card has rendered, so the absence is not a page
        // that never loaded.
        await screen.findByText('mfa.enroll.statusTitle');
        expect(screen.queryByRole('button', { name: /mfa\.removeMfa/ })).toBeNull();
    });

    it('a refused removal says so', async () => {
        deleteStatus = 403;
        render(<UserMfaPage />);
        fireEvent.click(await screen.findByRole('button', { name: /mfa\.removeMfa/ }));
        const confirm = await screen.findAllByRole('button', { name: /mfa\.removeMfa/ });
        fireEvent.click(confirm[confirm.length - 1]);
        expect(await screen.findByText('mfa.enroll.removeRefused')).toBeInTheDocument();
        expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    });

    async function enrolFirstCode() {
        verified = false;
        render(<UserMfaPage />);
        fireEvent.click(await screen.findByRole('button', { name: /mfa\.setUpMfa/ }));
        fireEvent.change(await screen.findByRole('textbox'), { target: { value: '123456' } });
        fireEvent.click(screen.getByRole('button', { name: /mfa\.enroll\.verifyEnable/ }));
        await waitFor(() => expect(calls.some((c) => c.url.endsWith('/enroll/verify'))).toBe(true));
    }

    it.each(['OPTIONAL', 'REQUIRED'])('a first code under %s goes to the code page by a full load', async (p) => {
        policy = p;
        await enrolFirstCode();
        await waitFor(() => expect(goToFullPage).toHaveBeenCalledTimes(1));
        expect(goToFullPage).toHaveBeenCalledWith('/t/farm/auth/mfa?next=%2Ft%2Ffarm%2Fsecurity%2Fmfa');
    });

    it('a first code with no code policy stays and says so', async () => {
        policy = 'DISABLED';
        await enrolFirstCode();
        expect(await screen.findByText('mfa.enroll.enrolledSuccess')).toBeInTheDocument();
        expect(goToFullPage).not.toHaveBeenCalled();
    });

    it('a `next` from the code page wins, sanitised', async () => {
        search = 'next=%2Ft%2Ffarm%2Fauth%2Fmfa%3Fnext%3D%252Ft%252Ffarm%252Fmap';
        await enrolFirstCode();
        await waitFor(() => expect(goToFullPage).toHaveBeenCalledTimes(1));
        expect(goToFullPage).toHaveBeenCalledWith('/t/farm/auth/mfa?next=%2Ft%2Ffarm%2Fmap');
    });
});
