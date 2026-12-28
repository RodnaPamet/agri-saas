/**
 * The farm picker and the share landing skip a farm whose Entra group gate
 * holds the person out, and send somebody with no other farm to `/no-tenant`,
 * which says why. The real `farmsHeldByEntraGate` runs over mocked rows.
 */
import { render, screen } from '@testing-library/react';
import { setViewport, restoreViewport, type Viewport } from './viewport';

const memberships = jest.fn();
let mockGateOn = true;
const mockId = '11111111-1111-4111-8111-111111111111';
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        tenantMembership: { findMany: () => memberships() },
        tenantIdentityProvider: {
            findMany: async () => [{ tenantId: 't-held', configJson: { aadTenantId: mockId, clientId: mockId, enforceGroupGate: mockGateOn } }],
        },
    },
}));
jest.mock('@/auth', () => ({ auth: async () => ({ user: { id: 'u-1' } }) }));
jest.mock('@/lib/auth/suspension-page', () => ({ redirectIfSuspended: async () => undefined }));
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: async () => true }));
jest.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
// Next's `redirect` throws; the destination is what these pages decide.
jest.mock('next/navigation', () => ({
    redirect: (to: string) => {
        throw new Error(`redirect:${to}`);
    },
}));

import TenantsPage from '@/app/tenants/page';
import SharePage from '@/app/share/page';

const farm = (name: string, held = false) => ({
    tenantId: `t-${name}`,
    role: 'EDITOR',
    entraGateDeniedAt: held ? new Date() : null,
    tenant: { slug: name, name },
});
const pages = {
    '/tenants': () => TenantsPage(),
    '/share': () => SharePage({ searchParams: Promise.resolve({}) }),
};

describe.each<Viewport>(['mobile', 'desktop'])('on %s', (viewport) => {
    beforeEach(() => {
        setViewport(viewport);
        mockGateOn = true;
    });
    afterEach(restoreViewport);

    describe.each([
        ['/tenants', 'dashboard'],
        ['/share', 'share'],
    ] as const)('%s', (page, landing) => {
        it('sends a person with only a held farm to the page that explains it', async () => {
            memberships.mockResolvedValue([farm('held', true)]);
            await expect(pages[page]()).rejects.toThrow('redirect:/no-tenant');
        });

        it('goes straight to the one farm that is open', async () => {
            memberships.mockResolvedValue([farm('held', true), farm('open')]);
            await expect(pages[page]()).rejects.toThrow(`redirect:/t/open/${landing}`);
        });

        it('lists the open farms, and the held one again once its gate is off', async () => {
            memberships.mockResolvedValue([farm('held', true), farm('one'), farm('two')]);
            const { unmount } = render(await pages[page]());
            expect(screen.queryByText('held')).toBeNull();
            expect(screen.getByText('two')).toBeInTheDocument();
            // The role's name from the catalogue (#3879), not "editor".
            if (page === '/tenants') expect(screen.getAllByText('EDITOR')).toHaveLength(2);
            unmount();

            mockGateOn = false;
            render(await pages[page]());
            expect(screen.getByText('held')).toBeInTheDocument();
        });
    });
});
