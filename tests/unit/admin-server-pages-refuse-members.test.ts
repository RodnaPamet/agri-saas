/**
 * `/admin/billing` and `/admin/ledger-integrity` answer not-found to a member
 * without `admin.manage`, BEFORE reading anything: the admin layout is a client
 * component, so whatever the page reads is in the response.
 */
import { getPermissionsForRole } from '@/lib/permissions';

const NOT_FOUND = new Error('NEXT_NOT_FOUND');
jest.mock('next/navigation', () => ({
    notFound: () => {
        throw NOT_FOUND;
    },
}));
jest.mock('next-intl/server', () => ({
    getLocale: async () => 'bg',
    getTranslations: async () => Object.assign((k: string) => k, { rich: (k: string) => k }),
}));

const ctxMock = jest.fn();
jest.mock('@/app-layer/context', () => ({ getTenantCtx: () => ctxMock() }));
jest.mock('@/lib/tenant-context', () => ({
    resolveTenantContext: async () => ({ tenant: { id: 't1', name: 'Farm' } }),
}));

const reads = { account: jest.fn(async () => null), events: jest.fn(async () => []), history: jest.fn(async () => []) };
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        billingAccount: { findUnique: () => reads.account() },
        billingEvent: { findMany: () => reads.events() },
    },
}));
jest.mock('@/app-layer/usecases/inventory', () => ({
    listLedgerReconciliationHistory: () => reads.history(),
}));
jest.mock('@/app/t/[tenantSlug]/(app)/admin/billing/BillingActions', () => ({ BillingActions: () => null }));
jest.mock('@/app/t/[tenantSlug]/(app)/admin/billing/BillingEventLog', () => ({ BillingEventLog: () => null }));
jest.mock('@/app/t/[tenantSlug]/(app)/admin/ledger-integrity/LedgerIntegrityClient', () => ({
    LedgerIntegrityClient: () => null,
}));

import BillingPage from '@/app/t/[tenantSlug]/(app)/admin/billing/page';
import LedgerIntegrityPage from '@/app/t/[tenantSlug]/(app)/admin/ledger-integrity/page';

const params = Promise.resolve({ tenantSlug: 'farm' });
const as = (role: Parameters<typeof getPermissionsForRole>[0]) =>
    ctxMock.mockResolvedValue({ userId: 'u1', tenantId: 't1', role, appPermissions: getPermissionsForRole(role) });

beforeEach(() => jest.clearAllMocks());

describe.each([
    ['billing', BillingPage],
    ['ledger-integrity', LedgerIntegrityPage],
])('/admin/%s', (_name, Page) => {
    it.each(['READER', 'EDITOR', 'AUDITOR', 'MECHANISATOR'] as const)('refuses a %s and reads nothing', async (role) => {
        as(role);
        await expect(Page({ params })).rejects.toBe(NOT_FOUND);
        for (const read of Object.values(reads)) expect(read).not.toHaveBeenCalled();
    });

    it.each(['ADMIN', 'OWNER'] as const)('control: serves an %s', async (role) => {
        as(role);
        await expect(Page({ params })).resolves.toBeTruthy();
        expect(Object.values(reads).some((r) => r.mock.calls.length > 0)).toBe(true);
    });
});
