/**
 * Unit tests for `deleteTenantUnderOrg` (soft-delete / "remove tenant"
 * from the org admin panel).
 *
 * Contract:
 *   - Only a tenant that belongs to THIS org and isn't already removed
 *     is reachable (org-scoped findFirst). A foreign/unknown id is a
 *     notFound — never touches another org's tenant.
 *   - On success it sets `deletedAt` (soft-delete; data retained) and
 *     does NOT delete the row or its children.
 *   - The farm's public page is withdrawn on the SAME transaction as the
 *     soft-delete (owner ruling 2026-12-21), so a rolled-back delete cannot
 *     leave a page withdrawn and a committed one cannot leave it up.
 *   - Its ACTIVE exchange listings are withdrawn on that transaction too, and
 *     browsing clients are told only when one was.
 */

const findFirst = jest.fn();
const update = jest.fn();
const updateListings = jest.fn();
// The transaction client handed to the callback. Its identity is what the
// withdrawal assertion compares against.
const txClient = {
    tenant: { update: (...a: unknown[]) => update(...a) },
    exchangeListing: { updateMany: (...a: unknown[]) => updateListings(...a) },
};
const transaction = jest.fn(async (fn: (tx: typeof txClient) => Promise<unknown>) => fn(txClient));

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        tenant: {
            findFirst: (...a: unknown[]) => findFirst(...a),
            update: (...a: unknown[]) => update(...a),
        },
        $transaction: (fn: (tx: typeof txClient) => Promise<unknown>) => transaction(fn),
    },
}));
const withdraw = jest.fn();
jest.mock('@/app-layer/usecases/public-farm-profile', () => ({
    withdrawFarmPublicationOnTx: (...a: unknown[]) => withdraw(...a),
}));
const publishListingChange = jest.fn();
jest.mock('@/lib/realtime/listing-broadcast', () => ({
    publishListingChange: () => publishListingChange(),
}));
// org-tenants.ts pulls these in at module load.
jest.mock('@/lib/security/tenant-keys', () => ({
    generateAndWrapDek: jest.fn(() => ({ wrapped: 'x' })),
}));
jest.mock('@/app-layer/usecases/org-provisioning', () => ({
    provisionAllOrgAdminsToTenant: jest.fn(),
}));
jest.mock('@/lib/observability/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { deleteTenantUnderOrg } from '@/app-layer/usecases/org-tenants';
import type { OrgContext } from '@/app-layer/types';

const ctx = {
    organizationId: 'org-1',
    userId: 'u-1',
    orgSlug: 'acme',
    requestId: 'req-1',
    orgRole: 'ORG_ADMIN',
    permissions: {},
} as unknown as OrgContext;

describe('deleteTenantUnderOrg', () => {
    beforeEach(() => {
        findFirst.mockReset();
        update.mockReset();
        withdraw.mockReset();
        updateListings.mockReset().mockResolvedValue({ count: 0 });
        publishListingChange.mockReset();
        transaction.mockClear();
    });

    it('soft-deletes a tenant belonging to the org (sets deletedAt, no hard delete)', async () => {
        findFirst.mockResolvedValue({ id: 't-1', slug: 'pwc-nis2', name: 'pwc-nis2' });
        update.mockResolvedValue({});

        const res = await deleteTenantUnderOrg(ctx, 't-1');

        // Looked it up scoped to the org + not-already-deleted.
        expect(findFirst.mock.calls[0][0].where).toMatchObject({
            id: 't-1',
            organizationId: 'org-1',
            deletedAt: null,
        });
        // Soft-delete: update sets deletedAt, targets the row by id.
        const upd = update.mock.calls[0][0];
        expect(upd.where).toEqual({ id: 't-1' });
        expect(upd.data.deletedAt).toBeInstanceOf(Date);
        expect(res.tenant).toEqual({ id: 't-1', slug: 'pwc-nis2', name: 'pwc-nis2' });
    });

    it('withdraws the farm page on the SAME transaction as the soft-delete', async () => {
        findFirst.mockResolvedValue({ id: 't-1', slug: 'pwc-nis2', name: 'pwc-nis2' });
        update.mockResolvedValue({});

        await deleteTenantUnderOrg(ctx, 't-1');

        expect(transaction).toHaveBeenCalledTimes(1);
        expect(withdraw).toHaveBeenCalledTimes(1);
        const [txArg, tenantId, opts] = withdraw.mock.calls[0];
        // The client the callback was given — not the global one.
        expect(txArg).toBe(txClient);
        expect(tenantId).toBe('t-1');
        expect(opts).toEqual({ unpublish: true });
    });

    it('withdraws the farm\'s ACTIVE listings on that transaction, and tells browsing clients', async () => {
        findFirst.mockResolvedValue({ id: 't-1', slug: 'pwc-nis2', name: 'pwc-nis2' });
        updateListings.mockResolvedValue({ count: 2 });

        await deleteTenantUnderOrg(ctx, 't-1');

        // Reachable only through the transaction client: the global mock has
        // no `exchangeListing`. The status alone, as a seller's withdrawal.
        expect(updateListings.mock.calls).toEqual([[{
            where: { sellerTenantId: 't-1', status: 'ACTIVE' },
            data: { status: 'WITHDRAWN' },
        }]]);
        expect(publishListingChange).toHaveBeenCalledTimes(1);
    });

    it('says nothing to browsing clients when the farm had no active listing', async () => {
        findFirst.mockResolvedValue({ id: 't-1', slug: 'pwc-nis2', name: 'pwc-nis2' });
        await deleteTenantUnderOrg(ctx, 't-1');
        expect(updateListings).toHaveBeenCalledTimes(1);
        expect(publishListingChange).not.toHaveBeenCalled();
    });

    it('rejects (notFound) a tenant not in this org — never updates', async () => {
        findFirst.mockResolvedValue(null);
        await expect(deleteTenantUnderOrg(ctx, 'foreign')).rejects.toThrow();
        expect(update).not.toHaveBeenCalled();
        expect(withdraw).not.toHaveBeenCalled();
        expect(updateListings).not.toHaveBeenCalled();
    });
});
