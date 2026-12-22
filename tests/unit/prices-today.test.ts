/**
 * «Цени днес» — `getPricesToday` delegates to the existing price reads and
 * adds no selection or staleness rule of its own.
 *
 * The two reads are mocked; `isMarketReferenceStale` is the REAL one, so the
 * staleness this asserts is the window the ranking uses.
 */
jest.mock('@/app-layer/usecases/trends', () => {
    const actual = jest.requireActual('@/app-layer/usecases/trends');
    return {
        ...actual,
        getMarketReferences: jest.fn(),
        getPriceTrends: jest.fn(),
    };
});

jest.mock('@/lib/billing/entitlements', () => ({
    assertNotPastDueRestricted: jest.fn(),
}));

import { assertNotPastDueRestricted } from '@/lib/billing/entitlements';
import { makeRequestContext } from '../helpers/make-context';
import { getPricesToday, measureUnit } from '@/app-layer/usecases/prices-today';
import {
    getMarketReferences,
    getPriceTrends,
    isMarketReferenceStale,
    type TrendSeries,
} from '@/app-layer/usecases/trends';

const refs = getMarketReferences as jest.MockedFunction<typeof getMarketReferences>;
const trends = getPriceTrends as jest.MockedFunction<typeof getPriceTrends>;

// 23:30 UTC on the 21st is already the 22nd in Sofia.
import { SOURCE_PLATFORM, sourceLabelKey } from '@/components/trends/trends-helpers';
import { OIL_BULLETIN_UNIT } from '@/lib/market/oil-bulletin-client';
import { PINK_SHEET_UNIT } from '@/lib/market/world-bank-client';

const NOW = new Date('2026-12-21T23:30:00Z');
const CTX = makeRequestContext('READER');
const gate = assertNotPastDueRestricted as jest.MockedFunction<typeof assertNotPastDueRestricted>;

function series(over: Partial<TrendSeries>): TrendSeries {
    return {
        source: 'oil-bulletin',
        sourceUrl: null,
        region: 'BG',
        stage: null,
        unit: OIL_BULLETIN_UNIT,
        currency: 'EUR',
        label: null,
        lastObservedAt: '2026-12-15',
        points: [
            { date: '2026-12-08', price: 1300 },
            { date: '2026-12-15', price: 1310 },
        ],
        ...over,
    };
}

beforeEach(() => {
    gate.mockReset();
    refs.mockReset();
    trends.mockReset();
});

describe('getPricesToday — crops', () => {
    it('quotes the ranked benchmark, per tonne, with the farm day from the server clock', async () => {
        refs.mockResolvedValue(
            new Map([
                [
                    'wheat',
                    {
                        commodity: 'wheat',
                        pricePerTonne: 188,
                        currency: 'EUR',
                        observedAt: '2026-12-16',
                        source: 'mzh',
                    },
                ],
            ]),
        );
        const out = await getPricesToday(CTX, 'wheat', 'bg', NOW);
        expect(refs).toHaveBeenCalledWith(['wheat'], NOW);
        expect(trends).not.toHaveBeenCalled();
        expect(out.day).toBe('2026-12-22');
        expect(out.prices).toEqual([
            {
                source: 'mzh',
                sourceUrl: null,
                label: null,
                region: 'BG',
                unit: 't',
                currency: 'EUR',
                price: 188,
                observedOn: '2026-12-16',
                stale: false,
            },
        ]);
    });

    it('returns a stale benchmark DATED and MARKED, never dropped', async () => {
        refs.mockResolvedValue(
            new Map([
                [
                    'maize',
                    {
                        commodity: 'maize',
                        pricePerTonne: 170,
                        currency: 'EUR',
                        observedAt: '2026-12-01',
                        source: 'zarnoborsa',
                    },
                ],
            ]),
        );
        const out = await getPricesToday(CTX, 'maize', 'bg', NOW);
        expect(out.prices).toHaveLength(1);
        expect(out.prices[0]).toMatchObject({ observedOn: '2026-12-01', stale: true, price: 170 });
    });

    it('answers an empty list when nothing quotes the crop', async () => {
        refs.mockResolvedValue(new Map());
        const out = await getPricesToday(CTX, 'sunflower', 'bg', NOW);
        expect(out).toEqual({ commodity: 'sunflower', day: '2026-12-22', prices: [] });
    });
});

describe('getPricesToday — inputs', () => {
    it("keeps both of diesel's tax stages and dates each line", async () => {
        trends.mockResolvedValue({
            commodity: 'diesel',
            range: '1y',
            generatedAt: NOW.toISOString(),
            series: [
                series({ label: 'with duties' }),
                series({ label: 'without duties', points: [{ date: '2026-12-15', price: 700 }] }),
            ],
        });
        const out = await getPricesToday(CTX, 'diesel', 'bg', NOW);
        expect(trends).toHaveBeenCalledWith('diesel', '1y', 'bg');
        expect(refs).not.toHaveBeenCalled();
        expect(out.prices.map((p) => [p.label, p.price, p.observedOn, p.stale])).toEqual([
            ['with duties', 1310, '2026-12-15', false],
            ['without duties', 700, '2026-12-15', false],
        ]);
    });

    it('marks a series past its own source window as stale and still returns it', async () => {
        trends.mockResolvedValue({
            commodity: 'urea',
            range: '1y',
            generatedAt: NOW.toISOString(),
            series: [
                series({
                    source: 'world-bank',
                    region: 'GLOBAL',
                    unit: 't',
                    currency: 'USD',
                    lastObservedAt: '2026-08-01',
                    points: [{ date: '2026-08-01', price: 400 }],
                }),
            ],
        });
        const out = await getPricesToday(CTX, 'urea', 'bg', NOW);
        expect(out.prices).toEqual([
            expect.objectContaining({ source: 'world-bank', price: 400, stale: true }),
        ]);
    });

    it('answers an empty list when the payload has no series', async () => {
        trends.mockResolvedValue({
            commodity: 'map',
            range: '1y',
            generatedAt: NOW.toISOString(),
            series: [],
        });
        expect((await getPricesToday(CTX, 'map', 'bg', NOW)).prices).toEqual([]);
    });
});

describe('getPricesToday — PAST_DUE', () => {
    it('asserts the trends capability BEFORE reading anything', async () => {
        gate.mockRejectedValue(Object.assign(new Error('restricted'), { code: 'PAST_DUE_RESTRICTED' }));
        await expect(getPricesToday(CTX, 'wheat', 'bg', NOW)).rejects.toThrow('restricted');
        expect(gate).toHaveBeenCalledWith(CTX, 'trends');
        expect(refs).not.toHaveBeenCalled();
        expect(trends).not.toHaveBeenCalled();
    });
});

describe('isMarketReferenceStale', () => {
    it('uses each source window, and reads an unparseable date as stale', () => {
        // ZarnoBorsa: 7 days. МЗХ: 21.
        expect(isMarketReferenceStale({ source: 'zarnoborsa', observedAt: '2026-12-14' }, NOW)).toBe(true);
        expect(isMarketReferenceStale({ source: 'zarnoborsa', observedAt: '2026-12-18' }, NOW)).toBe(false);
        expect(isMarketReferenceStale({ source: 'mzh', observedAt: '2026-12-02' }, NOW)).toBe(false);
        expect(isMarketReferenceStale({ source: 'mzh', observedAt: '2026-11-20' }, NOW)).toBe(true);
        expect(isMarketReferenceStale({ source: 'mzh', observedAt: 'not-a-date' }, NOW)).toBe(true);
    });
});

describe('measureUnit — one meaning for `unit`, the measure without the currency', () => {
    it('strips the currency the stored units carry, using the real constants', () => {
        expect(measureUnit(OIL_BULLETIN_UNIT, 'EUR')).toBe('1000l');
        expect(measureUnit(PINK_SHEET_UNIT, 'USD')).toBe('mt');
        expect(measureUnit('EUR/t', 'EUR')).toBe('t');
    });

    it('leaves a bare measure, and a different currency\u2019s prefix, alone', () => {
        expect(measureUnit('t', 'EUR')).toBe('t');
        expect(measureUnit('USD/mt', 'EUR')).toBe('USD/mt');
    });

    it('an input row carries the measure only — no «EUR/EUR/1000l»', async () => {
        trends.mockResolvedValue({
            commodity: 'diesel', range: '1y', generatedAt: NOW.toISOString(), series: [series({})],
        } as never);
        const out = await getPricesToday(CTX, 'diesel', 'bg', NOW);
        expect(out.prices.map((p) => `${p.currency}/${p.unit}`)).toEqual(['EUR/1000l']);
    });
});

describe('the platform override has a name of its own', () => {
    it('names it, and spells the source exactly as the override writer does', () => {
        // The client constant cannot import the usecase, so equality is asserted here.
        const { PLATFORM_OVERRIDE_SOURCE } = jest.requireActual('@/app-layer/usecases/market-price-overrides');
        expect(SOURCE_PLATFORM).toBe(PLATFORM_OVERRIDE_SOURCE);
        expect(sourceLabelKey(SOURCE_PLATFORM)).toBe('platform');
    });
});
