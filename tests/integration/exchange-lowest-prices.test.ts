/**
 * The lowest asking price per crop, which the strip on «Табло» shows.
 *
 * A wrong row here is either a price nobody can buy at, or an offer the
 * exchange itself hides. Every offer that must not count is CHEAPER than the
 * one that must, so counting it changes the answer.
 */
import { randomUUID } from 'crypto';

import { getLowestListingPrices } from '@/app-layer/usecases/exchange';
import prisma from '@/lib/prisma';
import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('the lowest asking price per crop', () => {
    const run = randomUUID().slice(0, 8);
    const [READER, SELLER, OPTED_OUT] = ['reader', 'seller', 'optout'].map((n) => `lp-${n}-${run}`);
    const tenants = [READER, SELLER, OPTED_OUT];
    const ctx = makeRequestContext('READER', { tenantId: READER, tenantSlug: READER, userId: `u-${run}` });
    const past = new Date('2020-01-01T00:00:00Z');

    const offer = (price: number | null, over: Record<string, unknown> = {}) =>
        prisma.exchangeListing.create({
            data: {
                sellerTenantId: SELLER, sellerUserId: `u-${run}`, side: 'SELL', commodity: 'wheat',
                quantityTonnes: 25, pricePerTonne: price, priceCurrency: 'EUR',
                regionCode: 'BG-16', regionName: 'Plovdiv', lat: 42.15, lon: 24.75, ...over,
            },
        });
    // Other suites leave offers in the shared table.
    const clear = () => prisma.exchangeListing.deleteMany({});

    beforeAll(async () => {
        for (const id of tenants) await prisma.tenant.create({ data: { id, slug: id, name: id } });
        await prisma.tenantModuleSettings.create({ data: { tenantId: OPTED_OUT, enabledModules: ['JOURNAL'] } });
    });
    beforeEach(clear);
    afterAll(async () => {
        await clear();
        await prisma.tenantModuleSettings.deleteMany({ where: { tenantId: { in: tenants } } });
        await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
    });

    it('is the cheapest open offer of each crop, across farms, in a fixed order', async () => {
        await offer(171, { commodity: 'barley' });
        await offer(201);
        await offer(188.5, { expiresAt: new Date(Date.now() + 86_400_000) });
        await offer(190, { sellerTenantId: READER });
        expect(await getLowestListingPrices(ctx)).toEqual([
            { commodity: 'wheat', pricePerTonne: '188.5', priceCurrency: 'EUR' },
            { commodity: 'barley', pricePerTonne: '171', priceCurrency: 'EUR' },
        ]);
    });

    it.each<[string, number | null, Record<string, unknown>]>([
        ['wanted, not offered', 10, { side: 'BUY' }],
        ['seed, not grain', 10, { kind: 'SEEDS' }],
        ['withdrawn', 10, { status: 'WITHDRAWN' }],
        ['past its date', 10, { expiresAt: past }],
        ['another currency', 10, { priceCurrency: 'USD' }],
        ['no price', null, {}],
        ['a price of zero', 0, {}],
        ['the seller is leaving', 10, { suppressedForDeletionAt: past }],
        ['the seller is suspended', 10, { hiddenForSuspensionAt: past }],
        ['removed by a moderator', 10, { removedByModerationAt: past }],
        ['the seller turned the exchange off', 10, { sellerTenantId: OPTED_OUT }],
        ['a crop the exchange does not know', 10, { commodity: 'Straw' }],
    ])('does not count: %s', async (_name, price, over) => {
        await offer(price, over);
        expect(await getLowestListingPrices(ctx)).toEqual([]);
        await offer(200);
        expect(await getLowestListingPrices(ctx)).toEqual([
            { commodity: 'wheat', pricePerTonne: '200', priceCurrency: 'EUR' },
        ]);
    });
});
