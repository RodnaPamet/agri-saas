/**
 * GET /api/t/[tenantSlug]/exchange/listings/[listingId]/share — #2772.
 *
 * Where a shared listing points, and the two rules a share inherits:
 *
 *   · PAST_DUE — sharing is market participation, so an unpaid farm's share is
 *     refused exactly as its feed is (#1325).
 *   · hidden listings — every hidden state is in the repository `where`, so a
 *     withdrawn, expired, deletion-suppressed or moderated listing reads as
 *     missing. Asserted on the `where` the REAL repository builds, because a
 *     mocked repository returning null proves nothing about which rows it
 *     would have returned.
 */
const getTenantCtxMock = jest.fn();
jest.mock('@/app-layer/context', () => ({
    __esModule: true,
    getTenantCtx: (...a: unknown[]) => getTenantCtxMock(...a),
}));
jest.mock('@/app-layer/usecases/modules', () => ({
    __esModule: true,
    assertModuleEnabled: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn() }));
jest.mock('@/lib/auth/app-base-url', () => ({
    getAppBaseUrl: () => 'https://app.agrent.bg',
}));

const pastDueMock = jest.fn();
jest.mock('@/lib/billing/entitlements', () => ({
    ...jest.requireActual('@/lib/billing/entitlements'),
    assertNotPastDueRestricted: (...a: unknown[]) => pastDueMock(...a),
}));

const mockDb = {} as Record<string, unknown>;
jest.mock('@/lib/db-context', () => ({
    __esModule: true,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) => fn(mockDb)),
}));
jest.mock('@/lib/db/rls-middleware', () => ({
    ...jest.requireActual('@/lib/db/rls-middleware'),
    __esModule: true,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runWithoutRls: jest.fn(async (opts: { reason: string }, fn: (db: any) => any) => {
        expect(['module-availability', 'exchange-farm-attribution']).toContain(opts.reason);
        return fn(mockDb);
    }),
}));

import { NextRequest } from 'next/server';
import { ExchangeRepository } from '@/app-layer/repositories/exchange';
import { GET } from '@/app/api/t/[tenantSlug]/exchange/listings/[listingId]/share/route';
import { codedForbidden } from '@/lib/errors/types';
import { makeRequestContext } from '../helpers/make-context';

const getShareable = jest.spyOn(ExchangeRepository, 'getShareableListing');
const moduleOff = jest.spyOn(ExchangeRepository, 'listTenantIdsWithModuleDisabled');
const brands = jest.spyOn(ExchangeRepository, 'listPublishedFarmBrands');

function call(listingId = 'lst-1') {
    return GET(new NextRequest(`http://localhost/api/t/viewer/exchange/listings/${listingId}/share`), {
        params: Promise.resolve({ tenantSlug: 'viewer', listingId }),
    });
}

beforeEach(() => {
    jest.clearAllMocks();
    pastDueMock.mockReset().mockResolvedValue(undefined);
    getShareable.mockReset().mockResolvedValue({ id: 'lst-1', sellerTenantId: 'seller-t' } as never);
    moduleOff.mockReset().mockResolvedValue([] as never);
    brands.mockReset().mockResolvedValue([] as never);
    getTenantCtxMock.mockResolvedValue(
        makeRequestContext('EDITOR', { tenantId: 'viewer-t', userId: 'u' }),
    );
});

describe('listing share target', () => {
    it('points at the SELLER’s public page when that farm is published', async () => {
        brands.mockResolvedValue([
            { tenantId: 'seller-t', handle: 'pobeda', displayName: 'Победа' },
        ] as never);
        const res = await call();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            listingId: 'lst-1',
            farm: { handle: 'pobeda', displayName: 'Победа' },
            url: 'https://app.agrent.bg/f/pobeda',
        });
    });

    it('answers a null url when the seller has no public page — a text-only share', async () => {
        const res = await call();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ listingId: 'lst-1', farm: null, url: null });
    });

    it('refuses a PAST_DUE-restricted farm before reading the listing', async () => {
        pastDueMock.mockRejectedValue(
            codedForbidden('PAST_DUE_RESTRICTED', 'restricted', { capability: 'exchange' }),
        );
        const res = await call();
        expect(res.status).toBe(403);
        expect((await res.json()).error.code).toBe('PAST_DUE_RESTRICTED');
        expect(pastDueMock).toHaveBeenCalledWith(expect.anything(), 'exchange');
        expect(getShareable).not.toHaveBeenCalled();
    });

    it('answers LISTING_NOT_FOUND when the shareable read finds nothing', async () => {
        getShareable.mockResolvedValue(null as never);
        const res = await call('gone');
        expect(res.status).toBe(404);
        expect((await res.json()).error.code).toBe('LISTING_NOT_FOUND');
    });

    it('withholds a listing whose seller switched the exchange off, as the feed does', async () => {
        moduleOff.mockResolvedValue(['seller-t'] as never);
        const res = await call();
        expect(res.status).toBe(404);
    });
});

describe('getShareableListing — every hidden state is in the WHERE', () => {
    it('filters ACTIVE, unexpired, not suppressed for deletion, not moderated', async () => {
        getShareable.mockRestore();
        const findFirst = jest.fn().mockResolvedValue(null);
        await ExchangeRepository.getShareableListing(
            { exchangeListing: { findFirst } } as never,
            'lst-1',
        );
        const where = findFirst.mock.calls[0][0].where;
        expect(where).toMatchObject({
            id: 'lst-1',
            status: 'ACTIVE',
            suppressedForDeletionAt: null,
            removedByModerationAt: null,
        });
        expect(where.OR).toEqual([
            { expiresAt: null },
            { expiresAt: { gt: expect.any(Date) } },
        ]);
    });
});
