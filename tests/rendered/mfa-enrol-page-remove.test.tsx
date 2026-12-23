/**
 * #3798 — «Remove» on the farm's code-setup page.
 *
 * A machine operator may reach this page to present or set up a code, and
 * nothing else: removing one is refused for them, so the page does not offer
 * it. For anybody, a removal the server refuses says so, rather than closing
 * the dialog on nothing.
 */
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setViewport, restoreViewport } from './viewport';

let role = 'EDITOR';
let deleteStatus = 200;
const calls: Array<{ url: string; method: string }> = [];

jest.mock('next/navigation', () => ({
    useSearchParams: () => new URLSearchParams(),
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), refresh: jest.fn() }),
    usePathname: () => '/t/farm/security/mfa',
}));
jest.mock('next-intl', () => ({ useTranslations: (ns: string) => (k: string) => `${ns}.${k}` }));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/farm${p}`,
    useTenantContext: () => ({ role, tenantId: 't-farm' }),
}));
jest.mock('@/lib/i18n/use-date-format', () => ({ useDateFormat: () => ({ formatDate: () => '2026-12-22' }) }));
jest.mock('@/components/ui/hooks/use-toast', () => ({
    __esModule: true,
    useToast: () => ({ success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() }),
}));

import UserMfaPage from '@/app/t/[tenantSlug]/(app)/security/mfa/page';

beforeEach(() => {
    role = 'EDITOR';
    deleteStatus = 200;
    calls.length = 0;
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ url: String(url), method });
        if (method === 'DELETE') {
            return { ok: deleteStatus === 200, status: deleteStatus, json: async () => ({}) } as Response;
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({
                isEnrolled: true, isVerified: true, enrolledAt: null, verifiedAt: null,
                tenantMfaPolicy: 'OPTIONAL', mfaRequired: false, secondFactorOwed: false,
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
});
