/**
 * A typed price stands until it is cleared (OD77), so «Цени» must show it
 * whatever range is chosen (#3777). Typed before the range, it used to arrive
 * with no points, and the feed it replaces on every other screen was drawn
 * instead. Against a real database, because the range is a filter on a
 * relation and a mocked client returns whatever it is given.
 */
import { getMarketReferences, getPriceTrends } from '@/app-layer/usecases/trends';
import { choosePriceSeries } from '@/lib/market/price-choice';
import { groupSeriesByRegionUnit, selectPrimaryGroup } from '@/components/trends/trends-helpers';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import type { PrismaClient } from '@prisma/client';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const daysAgo = (n: number) => new Date(new Date().setUTCHours(0, 0, 0, 0) - n * 86_400_000);
const day = (n: number) => daysAgo(n).toISOString().slice(0, 10);

interface Point { age: number; price: number; cleared?: boolean }

describeFn('a typed price entered before the chosen range', () => {
    let prisma: PrismaClient;

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
    });

    const wipe = async () => {
        await prisma.marketPricePoint.deleteMany({});
        await prisma.marketPriceSeries.deleteMany({});
    };
    beforeEach(wipe);
    afterAll(wipe);

    async function add(source: string, stage: string, unit: string, points: Point[], commodity = 'wheat', cleared = false) {
        await prisma.marketPriceSeries.create({
            data: {
                source, stage, unit, commodity, region: 'BG', currency: 'EUR',
                clearedAt: cleared ? new Date() : null,
                points: {
                    create: points.map((p) => ({
                        date: daysAgo(p.age), price: p.price, clearedAt: p.cleared ? new Date() : null,
                    })),
                },
            },
        });
    }

    it('is still the price on every range, with its newest point', async () => {
        await add('platform', '', 'EUR/t', [
            { age: 200, price: 201 },
            { age: 120, price: 219.8 },
            // Withdrawn, and newer: it must not come back as the price.
            { age: 110, price: 999, cleared: true },
        ]);
        await add('mzh', 'PURCHASE', 't', [{ age: 40, price: 190 }, { age: 10, price: 192 }]);

        const calculator = (await getMarketReferences(['wheat'])).get('wheat');
        expect(calculator).toMatchObject({ source: 'platform', pricePerTonne: 219.8, observedAt: day(120) });

        for (const range of ['1m', '3m'] as const) {
            const payload = await getPriceTrends('wheat', range, 'bg');
            const chosen = choosePriceSeries(payload.series, payload.generatedAt);
            expect(chosen).toMatchObject({
                source: 'platform',
                lastObservedAt: day(120),
                points: [{ date: day(120), price: 219.8 }],
            });
            // What the page draws, by its own choice of group.
            const group = selectPrimaryGroup(groupSeriesByRegionUnit(payload.series), payload.generatedAt);
            expect(group?.series.map((s) => s.source)).toEqual(['platform']);
            // The feed keeps the range it was asked for.
            expect(payload.series.find((s) => s.source === 'mzh')?.points[0].date).toBe(range === '1m' ? day(10) : day(40));
        }

        // Inside the range nothing changes: the whole run is there.
        const all = await getPriceTrends('wheat', 'all', 'bg');
        expect(all.series.find((s) => s.source === 'platform')?.points.map((p) => p.price)).toEqual([201, 219.8]);
    });

    it('typed diesel is shown instead of the bulletin, which is per 1000 litres', async () => {
        await add('platform', '', 'EUR/l', [{ age: 60, price: 1.42 }], 'diesel');
        await add('oil-bulletin', 'with-tax', 'EUR/1000l', [{ age: 5, price: 1820 }], 'diesel');
        const payload = await getPriceTrends('diesel', '1m', 'bg');
        const group = selectPrimaryGroup(groupSeriesByRegionUnit(payload.series), payload.generatedAt);
        expect(group).toMatchObject({ unit: 'EUR/l' });
    });

    it('a current ZarnoBorsa still comes first, and a cleared price stays gone', async () => {
        await add('platform', '', 'EUR/t', [{ age: 120, price: 219.8 }]);
        await add('zarnoborsa', 'EXW', 'EUR/t', [{ age: 3, price: 188.65 }]);
        const first = await getPriceTrends('wheat', '1m', 'bg');
        expect(choosePriceSeries(first.series, first.generatedAt)?.source).toBe('zarnoborsa');

        await wipe();
        await add('platform', '', 'EUR/t', [{ age: 120, price: 219.8, cleared: true }], 'wheat', true);
        await add('mzh', 'PURCHASE', 't', [{ age: 10, price: 192 }]);
        const second = await getPriceTrends('wheat', '1m', 'bg');
        expect(second.series.map((s) => s.source)).toEqual(['mzh']);
    });

    it('a feed that stopped before the range is still left out', async () => {
        await add('ec-agrifood', 'FGATE', 'EUR/t', [{ age: 90, price: 183 }]);
        expect((await getPriceTrends('wheat', '1m', 'bg')).series).toEqual([]);
    });
});
