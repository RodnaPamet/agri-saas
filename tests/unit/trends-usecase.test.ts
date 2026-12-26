/**
 * Unit test for the market-price trends read usecase.
 *
 * `getPriceTrends` reads the GLOBAL MarketPriceSeries/Point cache (no
 * tenantId) via the global prisma client and groups the result by
 * (source, region) so the chart can split lines by unit/currency. It is
 * Redis-cached per (commodity, range) for 6h. Both the prisma client and the
 * redis client are mocked here — no DB, no Redis.
 */

// jest.mock factories may reference vars prefixed with `mock` (hoisting rule).
const mockFindMany = jest.fn();
const mockGroupBy = jest.fn();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double, swapped per case
let mockRedis: any = null;

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        marketPriceSeries: { findMany: (...args: unknown[]) => mockFindMany(...args) },
        // `lastObservedAt` cannot ride on the `points` include — that relation
        // is filtered to the range window — so it comes from a grouped max.
        marketPricePoint: { groupBy: (...args: unknown[]) => mockGroupBy(...args) },
    },
}));
jest.mock('@/lib/redis', () => ({ getRedis: () => mockRedis, getCacheRedis: () => mockRedis }));
jest.mock('@/lib/observability/logger', () => ({
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

import { getPriceTrends, invalidatePriceTrendsCache } from '@/app-layer/usecases/trends';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

beforeEach(() => {
    mockFindMany.mockReset();
    mockGroupBy.mockReset();
    mockGroupBy.mockResolvedValue([]);
    mockRedis = null;
});

describe('getPriceTrends', () => {
    it('returns the empty-result shape when no series exist (Redis off)', async () => {
        mockFindMany.mockResolvedValue([]);
        const res = await getPriceTrends('wheat', '1y', 'bg');
        expect(res).toMatchObject({ commodity: 'wheat', range: '1y', series: [] });
        expect(typeof res.generatedAt).toBe('string');
        expect(mockFindMany).toHaveBeenCalledTimes(1);
    });

    it('groups series by (source, region) with per-series unit/currency + point shape', async () => {
        mockFindMany.mockResolvedValue([
            {
                source: 'ec-agrifood',
                region: 'BG',
                stage: 'Delivered to port',
                unit: 'EUR/t',
                currency: 'EUR',
                label: 'Common wheat',
                // DESCENDING, because that is what the query now asks for:
                // ascending + `take` returns the OLDEST points, which froze a
                // long series' headline in the past. The usecase reverses back
                // to chronological order, and this fixture has to mimic the DB
                // or the test proves nothing about the real ordering.
                points: [
                    { date: d('2025-01-13'), price: 181.5, meta: null },
                    { date: d('2025-01-06'), price: 178, meta: null },
                ],
            },
            {
                source: 'listings',
                region: 'BG',
                stage: null,
                unit: 'BGN/t',
                currency: 'BGN',
                label: 'Own-listings median',
                // k-anon count travels in point meta.
                points: [{ date: d('2025-01-13'), price: 350, meta: { count: 4 } }],
            },
        ]);

        const res = await getPriceTrends('wheat', '3m', 'bg');

        expect(res.commodity).toBe('wheat');
        expect(res.range).toBe('3m');
        expect(res.series).toHaveLength(2);

        const ec = res.series.find((s) => s.source === 'ec-agrifood')!;
        expect(ec).toMatchObject({ region: 'BG', unit: 'EUR/t', currency: 'EUR', label: 'Common wheat' });
        expect(ec.points).toEqual([
            { date: '2025-01-06', price: 178 },
            { date: '2025-01-13', price: 181.5 },
        ]);

        const listings = res.series.find((s) => s.source === 'listings')!;
        expect(listings).toMatchObject({ unit: 'BGN/t', currency: 'BGN' });
        // The listings point surfaces the distinct-tenant count from meta.
        expect(listings.points).toEqual([{ date: '2025-01-13', price: 350, count: 4 }]);
    });

    it('carries sourceUrl through to the payload, and null when the row has none', async () => {
        /*
         * The field exists because of a correction: asked whether the series
         * carried a source URL, I checked the COLUMN — populated, and
         * repointed every run — and answered yes. It was never on the wire, so
         * a client could not have linked its attribution however long it
         * waited. Existing is not mounted.
         *
         * Both arms in one case on purpose: a test that only asserted the
         * populated one would pass if the mapper hard-coded a string, and one
         * that only asserted null would pass if the field were dropped
         * entirely.
         */
        mockFindMany.mockResolvedValue([
            {
                source: 'mzh',
                sourceUrl: 'https://www.mzh.government.bg/x.pdf',
                region: 'BG',
                stage: 'PURCHASE',
                unit: 'EUR/t',
                currency: 'EUR',
                label: 'Хлебна пшеница',
                points: [{ date: d('2026-11-04'), price: 187, meta: null }],
            },
            {
                source: 'ec-agrifood',
                sourceUrl: null,
                region: 'BG',
                stage: null,
                unit: 'EUR/t',
                currency: 'EUR',
                label: 'wheat',
                points: [{ date: d('2026-11-04'), price: 183, meta: null }],
            },
        ]);
        const out = await getPriceTrends('wheat', 'all', 'bg');
        const bySource = new Map(out.series.map((s) => [s.source, s.sourceUrl]));
        expect(bySource.get('mzh')).toBe('https://www.mzh.government.bg/x.pdf');
        expect(bySource.get('ec-agrifood')).toBeNull();
    });

    it('drops series that have zero points in the window', async () => {
        mockFindMany.mockResolvedValue([
            { source: 'alpha-vantage', region: 'GLOBAL', stage: null, unit: 'USD/t', currency: 'USD', label: 'x', points: [] },
        ]);
        const res = await getPriceTrends('maize', '1m', 'bg');
        expect(res.series).toEqual([]);
    });

    it('serves a cache HIT without touching the DB', async () => {
        const cached = { commodity: 'barley', range: 'all', series: [{ source: 'ec-agrifood', region: 'BG', stage: null, unit: 'EUR/t', currency: 'EUR', label: null, points: [] }] };
        mockRedis = { get: jest.fn().mockResolvedValue(JSON.stringify(cached)), set: jest.fn() };

        const res = await getPriceTrends('barley', 'all', 'bg');

        expect(res).toEqual(cached);
        // v3 keys carry the READER'S LOCALE — the payload's labels are localised
        // at read time, so one cached body cannot serve both languages.
        expect(mockRedis.get).toHaveBeenCalledWith('trends:prices:v3:bg:barley:all');
        expect(mockFindMany).not.toHaveBeenCalled();
        expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it('on a cache MISS reads the DB and writes the cache with a 6h TTL', async () => {
        mockRedis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK') };
        mockFindMany.mockResolvedValue([]);

        await getPriceTrends('sunflower', '1y', 'bg');

        expect(mockFindMany).toHaveBeenCalledTimes(1);
        expect(mockRedis.set).toHaveBeenCalledTimes(1);
        const [key, , exFlag, ttl] = mockRedis.set.mock.calls[0];
        expect(key).toBe('trends:prices:v3:bg:sunflower:1y');
        expect(exFlag).toBe('EX');
        expect(ttl).toBe(21600); // 6h
    });

    it('falls back to a live DB read when Redis.get throws', async () => {
        mockRedis = { get: jest.fn().mockRejectedValue(new Error('redis down')), set: jest.fn().mockResolvedValue('OK') };
        mockFindMany.mockResolvedValue([]);

        const res = await getPriceTrends('wheat', '1y', 'bg');
        expect(res).toMatchObject({ commodity: 'wheat', range: '1y', series: [] });
        expect(mockFindMany).toHaveBeenCalledTimes(1);
    });

    it('returns the NEWEST points, in chronological order', async () => {
        // The query orders desc + takes; the usecase reverses. Together that
        // keeps the most recent MAX_POINTS_PER_SERIES rather than the oldest,
        // which is what the headline tiles read as "latest".
        mockFindMany.mockResolvedValue([
            {
                id: 's1',
                source: 'ec-agrifood',
                region: 'BG',
                stage: null,
                unit: 'EUR/t',
                currency: 'EUR',
                label: null,
                points: [
                    { date: d('2025-03-01'), price: 3, meta: null },
                    { date: d('2025-02-01'), price: 2, meta: null },
                    { date: d('2025-01-01'), price: 1, meta: null },
                ],
            },
        ]);

        const res = await getPriceTrends('wheat', 'all', 'bg');
        expect(res.series[0].points.map((p) => p.date)).toEqual([
            '2025-01-01',
            '2025-02-01',
            '2025-03-01',
        ]);
    });

    it('reports lastObservedAt from OUTSIDE the range window', async () => {
        // The whole point of the separate aggregate: on a short range the last
        // IN-WINDOW point would masquerade as the series' latest observation,
        // and a series that has since gone quiet would look current.
        mockFindMany.mockResolvedValue([
            {
                id: 'series-1',
                source: 'ec-agrifood',
                region: 'BG',
                stage: null,
                unit: 'EUR/t',
                currency: 'EUR',
                label: null,
                points: [{ date: d('2025-01-06'), price: 178, meta: null }],
            },
        ]);
        mockGroupBy.mockResolvedValue([
            { seriesId: 'series-1', _max: { date: d('2025-03-31') } },
        ]);

        const res = await getPriceTrends('wheat', '1m', 'bg');

        expect(res.series[0].points).toHaveLength(1);
        // Newer than any point in the returned window.
        expect(res.series[0].lastObservedAt).toBe('2025-03-31');
    });

    it('the latest-date aggregate IGNORES cleared points, like the points relation does', async () => {
        // A cleared point is a withdrawn typed price (#1587). Without the
        // filter, a price re-typed with an OLDER date read the withdrawn one's
        // date as its latest. Asserted on the query argument because the
        // aggregate is mocked: a mocked groupBy returns whatever it is given,
        // so only the `where` can show the filter is asked for.
        mockFindMany.mockResolvedValue([
            {
                id: 'series-p',
                source: 'platform',
                region: 'BG',
                stage: null,
                unit: 'EUR/t',
                currency: 'EUR',
                label: null,
                points: [{ date: d('2025-03-01'), price: 219.8, meta: null }],
            },
        ]);
        mockGroupBy.mockResolvedValue([{ seriesId: 'series-p', _max: { date: d('2025-03-01') } }]);

        await getPriceTrends('wheat', 'all', 'bg');

        expect(mockGroupBy).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { seriesId: { in: ['series-p'] }, clearedAt: null },
            }),
        );
    });

    it('reports lastObservedAt as null when the aggregate knows nothing', async () => {
        mockFindMany.mockResolvedValue([
            {
                id: 'series-9',
                source: 'listings',
                region: 'BG',
                stage: null,
                unit: 'BGN/t',
                currency: 'BGN',
                label: null,
                points: [{ date: d('2025-01-06'), price: 350, meta: null }],
            },
        ]);
        mockGroupBy.mockResolvedValue([]);

        const res = await getPriceTrends('wheat', 'all', 'bg');
        expect(res.series[0].lastObservedAt).toBeNull();
    });
});

describe('invalidatePriceTrendsCache', () => {
    it('drops every cached range for the commodities just written', () => {
        // Without this the 20-minute Barchart cron was pure waste: licensed
        // requests spent writing rows no reader would see for up to 6h.
        const del = jest.fn().mockResolvedValue(1);
        mockRedis = { get: jest.fn(), set: jest.fn(), del };

        return invalidatePriceTrendsCache(['wheat', 'maize']).then((n) => {
            // 2 commodities x 4 ranges x 2 LOCALES. The locale factor is the
            // point: if this stayed at 8 the sweep would be missing a whole
            // language's worth of keys and nothing else here would notice.
            expect(n).toBe(16);
            const keys = del.mock.calls[0] as string[];
            // EVERY locale, not just the caller's: an invalidation that swept
            // one language would leave the others serving pre-invalidation
            // data for the rest of the 6h TTL — a cache-key change whose
            // failure lands in the INVALIDATOR, far from the line that
            // changed.
            expect(keys).toContain('trends:prices:v3:bg:wheat:1m');
            expect(keys).toContain('trends:prices:v3:en:wheat:1m');
            expect(keys).toContain('trends:prices:v3:bg:maize:all');
            expect(keys).toContain('trends:prices:v3:en:maize:all');
        });
    });

    it('is a no-op without Redis, and never throws when Redis does', async () => {
        // A pull whose rows are already committed must not fail because a
        // cache could not be cleared — the reader just sees data one TTL old,
        // which is exactly the status quo.
        mockRedis = null;
        expect(await invalidatePriceTrendsCache(['wheat'])).toBe(0);

        mockRedis = { del: jest.fn().mockRejectedValue(new Error('redis down')) };
        expect(await invalidatePriceTrendsCache(['wheat'])).toBe(0);
    });

    it('does nothing when no commodities were touched', async () => {
        const del = jest.fn();
        mockRedis = { del };
        expect(await invalidatePriceTrendsCache([])).toBe(0);
        expect(del).not.toHaveBeenCalled();
    });
});
