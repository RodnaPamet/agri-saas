/**
 * Who may read the lowest prices on the exchange: not a farm that turned the
 * exchange off, and not one past its payment grace, as for the feed itself.
 */
import { NextRequest } from 'next/server';

jest.mock('@/app-layer/context', () => ({ getTenantCtx: jest.fn() }));
jest.mock('@/app-layer/usecases/modules', () => ({ assertModuleEnabled: jest.fn() }));
jest.mock('@/lib/billing/entitlements', () => ({
    assertWithinLimit: jest.fn(),
    assertNotPastDueRestricted: jest.fn(),
}));
jest.mock('@/app-layer/repositories/exchange', () => ({
    ExchangeRepository: {
        listTenantIdsWithModuleDisabled: jest.fn().mockResolvedValue([]),
        lowestSellPrices: jest.fn().mockResolvedValue([{ commodity: 'wheat', pricePerTonne: '188.5' }]),
    },
}));
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, fn: (db: unknown) => unknown) => fn({}),
}));
jest.mock('@/lib/db/rls-middleware', () => ({
    ...jest.requireActual('@/lib/db/rls-middleware'),
    runWithoutRls: (_opts: unknown, fn: (db: unknown) => unknown) => fn({}),
}));

import { getTenantCtx } from '@/app-layer/context';
import { ExchangeRepository } from '@/app-layer/repositories/exchange';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { GET } from '@/app/api/t/[tenantSlug]/exchange/lowest-prices/route';
import { assertNotPastDueRestricted } from '@/lib/billing/entitlements';
import { codedForbidden } from '@/lib/errors/types';
import { makeRequestContext } from '../helpers/make-context';

const get = () =>
    GET(new NextRequest('http://localhost/api/t/acme/exchange/lowest-prices'), {
        params: Promise.resolve({ tenantSlug: 'acme' }),
    });

beforeEach(() => {
    (getTenantCtx as jest.Mock).mockResolvedValue(makeRequestContext('READER'));
    (assertModuleEnabled as jest.Mock).mockReset();
    (assertNotPastDueRestricted as jest.Mock).mockReset();
    (ExchangeRepository.lowestSellPrices as jest.Mock).mockClear();
});

it('answers with the crop, its price and the currency, and nothing about the seller', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
        prices: [{ commodity: 'wheat', pricePerTonne: '188.5', priceCurrency: 'EUR' }],
    });
});

it.each([
    ['the exchange is off', assertModuleEnabled, 'EXCHANGE'],
    ['a payment is overdue', assertNotPastDueRestricted, 'exchange'],
])('refuses, and reads no offer, when %s', async (_name, gate, about) => {
    (gate as jest.Mock).mockRejectedValue(codedForbidden('PAST_DUE_RESTRICTED', 'no'));
    expect((await get()).status).toBe(403);
    expect(gate).toHaveBeenCalledWith(expect.anything(), about);
    expect(ExchangeRepository.lowestSellPrices).not.toHaveBeenCalled();
});
