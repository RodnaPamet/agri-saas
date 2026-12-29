/* eslint-disable @typescript-eslint/no-explicit-any -- standard test-mock
 * pattern; per-line typing has poor cost/benefit ratio (mirrors
 * cost-rollup-usecase.test.ts). */

/**
 * Unit tests for `src/app-layer/usecases/grain-net-worth.ts` —
 * COST_METRICS.GRAIN_NET_WORTH.
 *
 * `db` reads are mocked (mirrors cost-rollup-usecase.test.ts); the three
 * sibling usecases this module composes (`getCostRollupByPlanting`,
 * `getStockUseCost`, `getMarketReferences`) are mocked as boundaries so each test can drive
 * exactly the scenario it means to assert, without re-deriving either
 * usecase's own logic.
 */

const mockDb = {
    planting: { findMany: jest.fn() },
    inventoryLot: { findMany: jest.fn() },
    unit: { findMany: jest.fn() },
    parcelLease: { findMany: jest.fn() },
    parcel: { findMany: jest.fn() },
    costEntry: { findMany: jest.fn() },
    costEntryAllocationParcel: { findMany: jest.fn() },
    cropYieldForecast: { findMany: jest.fn() },
    // #1530 — the season WINDOWS a typed per-crop cost resolves against.
    season: { findMany: jest.fn() },
} as any;

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) => fn(mockDb)),
}));

const mockGetCostRollupByPlanting = jest.fn();
jest.mock('@/app-layer/usecases/cost-rollup', () => ({
    getCostRollupByPlanting: (...args: any[]) => mockGetCostRollupByPlanting(...args),
}));

const mockGetStockUseCost = jest.fn();
jest.mock('@/app-layer/usecases/stock-use-cost', () => ({
    getStockUseCost: (...args: any[]) => mockGetStockUseCost(...args),
}));

const mockGetMarketReferences = jest.fn();
jest.mock('@/app-layer/usecases/trends', () => ({
    getMarketReferences: (...args: any[]) => mockGetMarketReferences(...args),
}));

import { getGrainNetWorth } from '@/app-layer/usecases/grain-net-worth';
import { toCalculatorRow } from '@/lib/grain/calculator-payload';
import { makeRequestContext } from '../helpers/make-context';
import { assertNetWorthInvariants } from '../helpers/grain-net-worth-invariants';
import { costUncertainty } from '@/lib/grain/uncertainty';

const ctx = makeRequestContext('ADMIN', { tenantSlug: 'acme', tenantId: 'tenant-1' });

/** A single-planting, single-crop fixture — reused by several tests. */
function planting(overrides: Partial<Record<string, any>> = {}) {
    return {
        id: 'p-1',
        areaM2: 10_000, // 1 ha
        plannedYieldKgPerHa: 4000,
        parcelId: null,
        cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'wheat' } },
        ...overrides,
    };
}

/**
 * EVERY scenario in this file goes through here, which is the point.
 *
 * The identity `netWorth === netAssetPosition − cashCostTotal` used to be
 * asserted nowhere: each test hardcoded its own outputs, and the original
 * bug — `netWorth = netAssetPosition`, no cost subtracted — produced
 * numbers that were internally consistent and passed. Wrapping the call
 * means a scenario written about lease rent, payroll or exclusions now
 * checks the arithmetic too, without its author having thought about it.
 */
async function netWorthResult(...args: Parameters<typeof getGrainNetWorth>) {
    const result = await getGrainNetWorth(...args);
    assertNetWorthInvariants(result.rows);
    return result;
}

function resetMocks() {
    jest.clearAllMocks();
    mockDb.planting.findMany.mockResolvedValue([]);
    mockDb.inventoryLot.findMany.mockResolvedValue([]);
    mockDb.unit.findMany.mockResolvedValue([]);
    mockDb.parcelLease.findMany.mockResolvedValue([]);
    mockDb.parcel.findMany.mockResolvedValue([]);
    mockDb.costEntry.findMany.mockResolvedValue([]);
    mockDb.costEntryAllocationParcel.findMany.mockResolvedValue([]);
    mockDb.cropYieldForecast.findMany.mockResolvedValue([]);
    // Empty by default: a farm with no seasons puts every typed cost on its
    // calendar-year key, which is the owner's documented fallback and the
    // right default for a test that is not about seasons.
    mockDb.season.findMany.mockResolvedValue([]);
    mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
    mockGetStockUseCost.mockResolvedValue({ shares: [], capped: false });
    mockGetMarketReferences.mockResolvedValue(new Map());
}

/** Stock used on a wheat planting in the season the fixtures share. */
function stockShare(over: Partial<Record<string, any>> = {}) {
    const { amount = 100, currency = 'EUR', category = 'FERTILIZER', unpricedReason = null, use, ...rest } = over;
    return {
        use: use ?? {
            logEntryId: 'e-1',
            lotId: 'lot-1',
            lotCode: 'L-1',
            itemId: 'item-1',
            productName: 'Product',
            category,
            usedOn: new Date('2026-03-01T00:00:00Z'),
            parcelId: 'pa-1',
            amount,
            currency,
            unpricedReason,
        },
        amount,
        commodity: 'wheat',
        plantingId: 'p-1',
        seasonId: 's-1',
        harvestYear: 2026,
        ...rest,
    };
}

beforeEach(resetMocks);

/**
 * A lev figure as the euro the rent now resolves to.
 *
 * Owner ruling 2026-10-31: money rent is reported in EURO. These expectations
 * have moved TWICE and the second move deleted a helper, so a reader comparing
 * against git history should know which era they are in.
 *
 * Era 1 — a `лв/дка` lease (every lease recorded before that ruling) was
 * reported in lev, unlabelled. Era 2 — it CONVERTED at the legally fixed peg,
 * and the expectations here were written as `eur(1500)` rather than as the
 * resulting constant so the rate was visible. Era 3, #2793 — the peg is gone,
 * `€/дка` is the only money unit `resolveRentBasis` resolves, and a lev lease
 * is refused into `leasesUnresolvedRent`.
 *
 * So every lease fixture in this file is `€/дка` now, and the `eur()` helper
 * that divided by 1.95583 is deleted rather than redefined: a helper named
 * `eur` returning its own argument reads as a conversion that is still
 * happening. The one place lev still appears is the block that asserts it is
 * REFUSED.
 */

describe('getGrainNetWorth — standing crop', () => {
    it('computes expected kg end to end from plannedYieldKgPerHa × area, and excludes a planting with no estimate', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, plannedYieldKgPerHa: 4000 }), // 1 ha × 4000 kg/ha = 4000 kg
            planting({ id: 'p-2', areaM2: 20_000, plannedYieldKgPerHa: null }), // excluded — no estimate
        ]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 300, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);

        expect(result.rows).toHaveLength(1);
        const wheat = result.rows[0];
        expect(wheat.commodity).toBe('wheat');
        expect(wheat.standingCropExpectedKg).toBe(4000);
        expect(wheat.standingCropAreaHa).toBe(1);
        expect(wheat.standingCropPlantingIds).toEqual(['p-1']);
        // 4000 kg = 4 t × 300 BGN/t = 1200
        expect(wheat.standingCropValue).toBe(1200);
        expect(result.exclusions.plantingsMissingYieldEstimate.map((e) => e.id)).toEqual(['p-2']);
    });

    it('excludes a planting whose crop has no canonical commodity, naming it', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-3', cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: null } } }),
        ]);

        const result = await netWorthResult(ctx);

        expect(result.rows).toEqual([]);
        expect(result.exclusions.plantingsUnknownCommodity.map((e) => e.id)).toEqual(['p-3']);
    });
});

describe('getGrainNetWorth — per-decare figures', () => {
    it('divides by the INCLUDED-planting area, not everything planted', async () => {
        // THE DENOMINATOR. Two plantings, one with no yield estimate. Only
        // the estimated one contributes tonnage and value, so only its area
        // may sit under the line — otherwise the margin silently understates
        // by however many plantings lacked an estimate.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-in', areaM2: 100_000, plannedYieldKgPerHa: 4000 }), // 10 ha
            planting({ id: 'p-out', areaM2: 300_000, plannedYieldKgPerHa: null }), // 30 ha, excluded
        ]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 300, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        // 10 ha included ⇒ 100 dca, NOT 400.
        expect(wheat.standingCropAreaHa).toBe(10);
        expect(wheat.perArea.areaDca).toBe(100);
        // 10 ha × 4000 kg/ha = 40 t × 300 = 12,000 over 100 dca.
        expect(wheat.perArea.standingValuePerDca).toBe(120);
    });

    it('says the margin is PARTIAL when cost covers land the revenue does not', async () => {
        // The excluded planting keeps its cost in cashCostTotal while
        // contributing no area and no value, so the two sides describe
        // different amounts of land.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-in', areaM2: 100_000, plannedYieldKgPerHa: 4000 }),
            planting({ id: 'p-out', areaM2: 100_000, plannedYieldKgPerHa: null }),
        ]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 300, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);
        expect(result.rows[0].perArea.uncertainty).toBe('partial');
    });

    it('refuses per-dca for a commodity that is only in store', async () => {
        // No standing crop ⇒ no area ⇒ nothing to divide by. A stated
        // refusal, never Infinity.
        mockDb.planting.findMany.mockResolvedValue([]);
        mockDb.inventoryLot.findMany.mockResolvedValue([
            { id: 'lot-1', quantityOnHand: 7000, unitId: 'u-kg', item: { name: 'Wheat' } },
        ]);
        mockDb.unit.findMany.mockResolvedValue([{ id: 'u-kg', key: 'kg' }]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 300, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        expect(wheat.grainOnHandValue).toBe(2100);
        expect(wheat.perArea.marginPerDca).toBeNull();
        expect(wheat.perArea.uncertainty).toBe('refused');
        expect(wheat.perArea.refusalCode).toBe('NO_STANDING_CROP_AREA');
    });
});

describe('getGrainNetWorth — grain on hand', () => {
    it('converts quantityOnHand to tonnes via the lot\'s own unit, never assuming it is already tonnes', async () => {
        mockDb.inventoryLot.findMany.mockResolvedValue([
            { id: 'lot-1', quantityOnHand: 5000, unitId: 'u-kg', item: { name: 'Wheat' } }, // 5000 kg = 5 t
            { id: 'lot-2', quantityOnHand: 2, unitId: 'u-t', item: { name: 'Wheat' } }, // already tonnes
        ]);
        mockDb.unit.findMany.mockResolvedValue([
            { id: 'u-kg', key: 'kg' },
            { id: 'u-t', key: 't' },
        ]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 300, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.grainOnHandTonnes).toBe(7);
        expect(wheat.grainOnHandLotIds.sort()).toEqual(['lot-1', 'lot-2']);
        expect(wheat.grainOnHandValue).toBe(2100); // 7 t × 300
    });

    it('excludes a lot whose unit cannot be resolved to a mass, naming the lot and unit key', async () => {
        mockDb.inventoryLot.findMany.mockResolvedValue([
            { id: 'lot-3', quantityOnHand: 10, unitId: 'u-each', item: { name: 'Wheat' } },
            { id: 'lot-4', quantityOnHand: 1, unitId: 'u-missing', item: { name: 'Wheat' } },
        ]);
        mockDb.unit.findMany.mockResolvedValue([{ id: 'u-each', key: 'each' }]);

        const result = await netWorthResult(ctx);

        expect(result.rows).toEqual([]);
        // The LABEL names both, which is what this test always meant:
        // the lot by its item name and the unit that failed to resolve.
        // It used to assert {lotId, unitKey} — the raw shape a farmer was
        // then shown as a cuid.
        expect(result.exclusions.lotsUnresolvedUnit).toEqual([
            { id: 'lot-3', label: 'Wheat (each)' },
            { id: 'lot-4', label: 'Wheat' },
        ]);
    });

    it('excludes a HARVESTED_PRODUCE lot whose item name names no canonical commodity', async () => {
        mockDb.inventoryLot.findMany.mockResolvedValue([
            { id: 'lot-5', quantityOnHand: 100, unitId: 'u-kg', item: { name: 'Some Unrecognised Grain' } },
        ]);
        mockDb.unit.findMany.mockResolvedValue([{ id: 'u-kg', key: 'kg' }]);

        const result = await netWorthResult(ctx);

        expect(result.rows).toEqual([]);
        expect(result.exclusions.lotsUnknownCommodity.map((e) => e.id)).toEqual(['lot-5']);
    });
});

describe('getGrainNetWorth — attributed crop cost (reused from cost-rollup)', () => {
    it('sums the journal money of getCostRollupByPlanting per commodity, with its currencies', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1' }),
            planting({ id: 'p-2' }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({
            rows: [
                // 'USD' rather than 'BGN', and the pair is the point. The real
                // `getCostRollupByPlanting` cannot return 'BGN': its
                // `resolvedCurrency` maps every non-FOREIGN code to
                // EXCHANGE_CURRENCY, so a lev row comes back 'EUR'. A double
                // that cannot produce the shape the code receives is the thing
                // `costEntry`'s docblock below warns about — and this one was
                // asserting a union of two currencies that the rollup, after
                // #2397, can only produce when one of them is genuinely
                // foreign. So the fixture is corrected, not the expectation.
                { plantingId: 'p-1', logEntryCost: 1000, logEntryCurrencies: ['USD'] },
                { plantingId: 'p-2', logEntryCost: 500, logEntryCurrencies: ['EUR'] },
            ],
            truncated: false,
            unvalued: { noUnitCost: 0, unitMismatch: 0 },
        });

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.attributedCropCost).toBe(1500);
        expect(wheat.attributedCropCostCurrencies.sort()).toEqual(['EUR', 'USD']);
        // Neither individual row was mixed, but the UNION has two currencies —
        // the module states this plainly rather than re-deriving a stricter
        // guarantee cost-rollup's own composition does not provide.
        expect(mockGetCostRollupByPlanting).toHaveBeenCalledWith(ctx, { seasonId: undefined, take: 2000 });
    });

    it('names a cost-rollup row whose planting has no resolvable commodity', async () => {
        mockGetCostRollupByPlanting.mockResolvedValue({
            rows: [{ plantingId: 'p-orphan', logEntryCost: 50, logEntryCurrencies: ['EUR'] }],
            truncated: false,
            unvalued: { noUnitCost: 0, unitMismatch: 0 },
        });

        const result = await netWorthResult(ctx);

        expect(result.rows).toEqual([]);
        expect(result.exclusions.plantingsUnknownCommodity.map((e) => e.id)).toEqual(['p-orphan']);
    });
});

describe('getGrainNetWorth — rent attribution', () => {
    it('splits money rent pro-rata by area across a parcel\'s plantings', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1' }), // 1 ha
            planting({ id: 'p-2', areaM2: 20_000, parcelId: 'parcel-1' }), // 2 ha
        ]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-1',
                rentAmount: 50, // €/дка
                rentUnit: '€/дка',
                rentUnitRaw: '€/дка',
                parcel: { areaHa: 3 },
            },
        ]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        // perHa = 50 × 10 = 500 leva/ha; total for the 3 ha parcel = 1500;
        // split 1 ha / 2 ha ⇒ entirely attributed to the SAME commodity
        // here, so the row total is the full 1500.
        expect(wheat.rentCostMoneyAmount).toBe(1500);
    });

    it('values produce rent (кг/дка) via the commodity price rather than adding kg to money', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', areaM2: 5000, parcelId: 'parcel-2' })]); // 0.5 ha
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-2',
                parcelId: 'parcel-2',
                rentAmount: 100, // кг/дка
                rentUnit: 'кг/дка',
                rentUnitRaw: 'кг/дка',
                parcel: { areaHa: 0.5 },
            },
        ]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 300, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        // kgPerHa = 100 × 10 = 1000 kg/ha; total for 0.5 ha = 500 kg.
        expect(wheat.rentCostProduceKg).toBe(500);
        // 500 kg = 0.5 t × 300 = 150.
        expect(wheat.rentCostProduceValue).toBe(150);
        expect(result.exclusions.leasesProduceRentUnpriced).toEqual([]);
    });

    it('excludes produce rent from cost — never blended with money — when its commodity has no price', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', areaM2: 5000, parcelId: 'parcel-2' })]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-2',
                parcelId: 'parcel-2',
                rentAmount: 100,
                rentUnit: 'кг/дка',
                rentUnitRaw: 'кг/дка',
                parcel: { areaHa: 0.5 },
            },
        ]);
        // No market reference for wheat.

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.rentCostProduceKg).toBe(500);
        expect(wheat.rentCostProduceValue).toBeNull();
        expect(result.exclusions.leasesProduceRentUnpriced.map((e) => e.id)).toEqual(['lease-2']);
    });

    it('names a lease whose rent unit does not resolve', async () => {
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-3',
                parcelId: 'parcel-9',
                rentAmount: 150,
                rentUnit: null,
                rentUnitRaw: '150 лв/ха', // not a canonical per-decare rate
                parcel: { areaHa: 2 },
            },
        ]);

        const result = await netWorthResult(ctx);

        expect(result.exclusions.leasesUnresolvedRent).toHaveLength(1);
        // `.id`, not `.leaseId` — every exclusion class is one shape now,
        // and each entry carries a human label beside the id.
        expect(result.exclusions.leasesUnresolvedRent[0].id).toBe('lease-3');
    });

    it('names a resolved lease with no in-scope planting to attribute its rent to', async () => {
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-4',
                parcelId: 'parcel-empty',
                rentAmount: 20,
                rentUnit: '€/дка',
                rentUnitRaw: '€/дка',
                parcel: { areaHa: 1 },
            },
        ]);

        const result = await netWorthResult(ctx);

        expect(result.exclusions.leasesUnattributed.map((e) => e.id)).toEqual(['lease-4']);
    });
});

describe('getGrainNetWorth — payroll allocation', () => {
    it('attributes a directly-linked row without setting payrollAllocated', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1' })]);
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'pay-1', category: 'PAYROLL', amount: 200, currency: 'EUR', plantingId: 'p-1', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.payrollCost).toBe(200);
        expect(wheat.payrollCostCurrencies).toEqual(['EUR']);
        expect(wheat.payrollAllocated).toBe(false);
    });

    it('allocates an unattributed row pro-rata by area share and sets payrollAllocated + per-currency grouping', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'wheat' } } }), // 1 ha
            planting({ id: 'p-3', areaM2: 5_000, cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } } }), // 0.5 ha
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            // `'EURO'` rather than `'BGN'` since #2793. This case is about a
            // SPELLING difference not reading as two currencies, which is the
            // half of #2546 that survived the peg's removal — and `'EURO'` is
            // the spelling the owner's own farm actually stored. A lev row here
            // would now be a real mix and the allocation assertions below would
            // be grading the refusal instead of the pro-rata split.
            { id: 'pay-2', category: 'PAYROLL', amount: 300, currency: 'EURO', plantingId: null, seasonId: 's-1' },
            { id: 'pay-3', category: 'PAYROLL', amount: 60, currency: 'EUR', plantingId: null, seasonId: 's-1' },
        ]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        const maize = result.rows.find((r) => r.commodity === 'maize')!;
        // Weight: wheat 1/1.5 = 2/3, maize 0.5/1.5 = 1/3.
        // The pool is 360: both rows are euro under different spellings, so
        // they fold into one pool before anything is allocated and the SHARES
        // are euro shares of a euro pool.
        const pool = 300 + 60;
        expect(wheat.payrollCost).toBeCloseTo((2 / 3) * pool, 2);
        expect(maize.payrollCost).toBeCloseTo((1 / 3) * pool, 2);
        expect(wheat.payrollAllocated).toBe(true);
        expect(maize.payrollAllocated).toBe(true);
        // ONE currency, and NOT mixed — this assertion is the inverse of what
        // it was before #2546, and the reversal is that change's whole point.
        // A farm recording euro under two spellings was reading as two
        // currencies, so `Калкулатор` refused it a cost figure.
        //
        // #2546 also made LEV addable, at the fixed peg, and #2793 took that
        // back once no production row needed it — so the live claim is
        // narrower than it was: euro SPELLINGS fold, and nothing converts. A
        // genuinely foreign currency was never addable, and the test below
        // holds that line.
        expect(wheat.payrollCostCurrencies).toEqual(['EUR']);
        expect(wheat.payrollCostCurrencyMixed).toBe(false);
    });

    it('STILL refuses a genuinely foreign payroll currency — the mix that is real', async () => {
        // The counterpart to the test above. Folding the euro spellings must
        // not fold everything: there is no FX table in this product, so a
        // dollar row and a euro row cannot be added, and the refusal has to
        // survive the fix that stopped it firing on a spelling difference.
        // Since #2793 a lev row is on THIS side of the line, not that one.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'wheat' } } }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'pay-eur', category: 'PAYROLL', amount: 100, currency: 'EUR', plantingId: 'p-1', seasonId: null },
            { id: 'pay-usd', category: 'PAYROLL', amount: 50, currency: 'USD', plantingId: 'p-1', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);
        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;

        expect(wheat.payrollCostCurrencies.sort()).toEqual(['EUR', 'USD']);
        expect(wheat.payrollCostCurrencyMixed).toBe(true);
    });

    it('names a payroll row with nothing to allocate against', async () => {
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'pay-4', category: 'PAYROLL', amount: 15, currency: 'BGN', plantingId: null, seasonId: 'season-with-no-plantings' },
        ]);

        const result = await netWorthResult(ctx);

        expect(result.exclusions.payrollUnattributable.map((e) => e.id)).toEqual(['pay-4']);
    });

    it('names a directly-linked row whose planting has no resolvable commodity', async () => {
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'pay-5', category: 'PAYROLL', amount: 10, currency: 'BGN', plantingId: 'p-missing', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);

        expect(result.exclusions.payrollUnattributable.map((e) => e.id)).toEqual(['pay-5']);
        expect(result.exclusions.plantingsUnknownCommodity.map((e) => e.id)).toEqual(['p-missing']);
    });
});

describe('getGrainNetWorth — currency handling and net worth', () => {
    it('three spellings of two currencies that both resolve to EUR are NOT mixed', async () => {
        /*
         * The owner's own farm, reproduced (#2397). Measured in production on
         * 2026-10-31: 14 cost rows — 10 `'EUR'` on wheat, and four farm-wide
         * TARGET rows with no target carrying 3 x `'EURO'` and 1 x `'BGN'`.
         *
         * `normaliseCostToEur` resolves all three spellings to euro and has
         * always been used for the AMOUNTS. The currency SETS were built from
         * the raw strings, so `cashCostCurrencies.size > 1` read one currency
         * as three and `Калкулатор` withheld cost and margin per дка with
         * COST_CURRENCY_MIXED. The farm has no leases at all, so the rent fix
         * in #2539 could not have been its cause.
         *
         * `cost-rollup.ts` was never affected: its private `resolvedCurrency`
         * has always collapsed non-foreign codes to EUR. This usecase reads
         * the same column and had no counterpart.
         */
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.parcelLease.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'c-eur', category: 'OTHER', amount: 100, currency: 'EUR', plantingId: 'p-1', seasonId: null },
            { id: 'c-euro', category: 'PAYROLL', amount: 10, currency: 'EURO', plantingId: 'p-1', seasonId: null },
            { id: 'c-bgn', category: 'OTHER', amount: 20, currency: 'BGN', plantingId: 'p-1', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        expect(wheat.cashCostCurrencies).toEqual(['EUR']);
        expect(wheat.cashCostCurrencyMixed).toBe(false);
    });

    it('a cost row with NO currency does not take down the whole calculator', async () => {
        /*
         * #2547, kept through the #2546 merge. `computeCashOut` keyed its Map
         * on `row.currency` and sorted with `a.currency.localeCompare(...)`.
         * `CostEntry.currency` is nullable, so a null key threw a TypeError —
         * and this runs inside `buildCalculatorPayload`, so the cost is not one
         * missing section: `/grain/calculator` answers 500 and the phone shows
         * its failure state for EVERY crop on the farm.
         */
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.parcelLease.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'c-null', category: 'OTHER', amount: 40, currency: null, plantingId: 'p-1', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);

        // It returns at all — that is the assertion. Before the fix this threw.
        expect(result.cashOut).toEqual([
            { currency: 'EUR', amount: 40, categories: ['OTHER'] },
        ]);
    });

    it('a blank-string currency buckets with the unrecorded ones, not as its own line', async () => {
        // #2547. `''` is the other shape the column takes. Two lines for "no
        // currency recorded" would be a breakdown that double-counts a farm's
        // own categories.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.parcelLease.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'c-null', category: 'OTHER', amount: 40, currency: null, plantingId: 'p-1', seasonId: null },
            { id: 'c-blank', category: 'FUEL', amount: 10, currency: '   ', plantingId: 'p-1', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);
        expect(result.cashOut).toEqual([
            { currency: 'EUR', amount: 50, categories: ['FUEL', 'OTHER'] },
        ]);
    });

    it('does NOT fold BGN into EUR, and keeps the lev amount under its own code', async () => {
        /*
         * THIS ASSERTION HAS NOW FLIPPED TWICE IN PLACE, which is why it is
         * kept here rather than rewritten: the history is the only thing that
         * says whether folding is safe, and the answer has depended on
         * something outside this file each time.
         *
         * #2547 shipped `does NOT fold BGN into EUR — that needs the amounts
         * converted (#2546)`, as the deliberate boundary of a crash fix:
         * collapsing `'BGN'` here would have relabelled a lev amount as euro
         * without dividing by the peg, overstating it by 1.95583x.
         *
         * #2546 converted the amounts at the read site, so the condition the
         * control was waiting for was met and this flipped to `DOES fold`.
         *
         * #2793 removed the peg — the production lev cost row was deleted and
         * the save path had refused one since #2398 — so the amount stopped
         * converting and the label stopped folding, TOGETHER. That is the
         * invariant both earlier states were instances of: the LABEL and the
         * AMOUNT move together or neither moves. A reader who finds only one
         * of these three states cannot tell a safe fold from an unsafe one.
         */
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.parcelLease.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'c-eur', category: 'OTHER', amount: 40, currency: 'EUR', plantingId: 'p-1', seasonId: null },
            { id: 'c-bgn', category: 'FUEL', amount: 100, currency: 'BGN', plantingId: 'p-1', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);

        // TWO lines, and the euro one carries 40 — not 140, and not the 51.13
        // the peg used to produce. The lev row keeps its RAW amount under its
        // OWN code, exactly as a FOREIGN row always has: `cashOut` is a series
        // grouped BY currency, so what stops a blend is the separate line, not
        // a withheld figure. Dropping the row instead would take real money
        // out of a total nobody was told was incomplete.
        expect(result.cashOut.map((l) => l.currency).sort()).toEqual(['BGN', 'EUR']);
        const eurLine = result.cashOut.find((l) => l.currency === 'EUR')!;
        expect(eurLine.amount).toBeCloseTo(40, 2);
        expect(eurLine.categories).toEqual(['OTHER']);
        // The lev row is NAMED rather than dropped: a farm that has such a row
        // must be able to see it exists, which is the same reason a FOREIGN
        // row keeps its code in the case below.
        const bgnLine = result.cashOut.find((l) => l.currency === 'BGN')!;
        expect({ categories: bgnLine.categories, amount: bgnLine.amount }).toEqual({
            categories: ['FUEL'],
            amount: 100,
        });
    });

    it('a genuinely FOREIGN currency is still mixed, and keeps its own code', async () => {
        // The control. Collapsing every code to EUR would pass the test above
        // and silently add dollars to euros — which is the error this change
        // is the opposite of. `normaliseCostToEur` refuses USD with FOREIGN
        // and withholds the amount; the set must keep saying so.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.parcelLease.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'c-eur', category: 'PAYROLL', amount: 100, currency: 'EUR', plantingId: 'p-1', seasonId: null },
            { id: 'c-usd', category: 'PAYROLL', amount: 50, currency: 'USD', plantingId: 'p-1', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        expect(wheat.cashCostCurrencies.sort()).toEqual(['EUR', 'USD']);
        expect(wheat.cashCostCurrencyMixed).toBe(true);
    });

    it('an UNRECORDED currency counts as euro, by owner ruling', async () => {
        // 2026-10-26, EUR-only: a blank currency on a farm that can only
        // record euro is a missing LABEL, not an unknown unit.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.parcelLease.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'c-eur', category: 'PAYROLL', amount: 100, currency: 'EUR', plantingId: 'p-1', seasonId: null },
            { id: 'c-blank', category: 'PAYROLL', amount: 5, currency: null, plantingId: 'p-1', seasonId: null },
        ]);

        const result = await netWorthResult(ctx);
        expect(result.rows[0].cashCostCurrencies).toEqual(['EUR']);
        expect(result.rows[0].cashCostCurrencyMixed).toBe(false);
    });

    it('a лв/дка rent contributes EUR to cashCostCurrencies, not a sentinel', async () => {
        /*
         * THE BUG, asserted on the path it actually took.
         *
         * The per-crop rent total feeds `cashCostCurrencies`, and that tag used
         * to be `UNKNOWN_RENT_CURRENCY` for any non-zero money rent whatever
         * the unit — so a farm whose costs were otherwise euro read as
         * mixed-currency and `Калкулатор` withheld its cost and margin per дка.
         *
         * Found by mutation: re-tagging the sentinel here left every other test
         * in this file green, because the only assertion that caught it went
         * through the UNALLOCATED path. The attributed path — the one a farm
         * with plantings actually uses — had no currency assertion at all,
         * which is precisely the gap the original defect lived in.
         */
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.costEntry.findMany.mockResolvedValue([]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-1',
                rentAmount: 50,
                rentUnit: '€/дка',
                rentUnitRaw: '€/дка',
                parcel: { areaHa: 1 },
            },
        ]);

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        expect(wheat.rentCostMoneyAmount).toBe(500);
        expect(wheat.cashCostCurrencies).toEqual(['EUR']);
        expect(wheat.cashCostCurrencies).not.toContain('UNKNOWN');
        // And the consequence the owner sees: nothing is mixed, so no refusal.
        expect(wheat.cashCostCurrencyMixed).toBe(false);
    });

    it('a €/дка rent does the same without any conversion', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.costEntry.findMany.mockResolvedValue([]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-1',
                rentAmount: 25,
                rentUnit: '€/дка',
                rentUnitRaw: '€/дка',
                parcel: { areaHa: 1 },
            },
        ]);

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        // 25 €/дка over 1 ha = 250 €, straight through.
        expect(wheat.rentCostMoneyAmount).toBe(250);
        expect(wheat.cashCostCurrencies).toEqual(['EUR']);
    });

    it('produce rent contributes NO currency at all', async () => {
        // The control for the two above: `кг/дка` is a mass, so it must not
        // acquire a currency on its way through. A fix that labelled every
        // rent EUR would pass both tests above and break this one.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.costEntry.findMany.mockResolvedValue([]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-1',
                rentAmount: 25,
                rentUnit: 'кг/дка',
                rentUnitRaw: 'кг/дка',
                parcel: { areaHa: 1 },
            },
        ]);

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        expect(wheat.rentCostMoneyAmount).toBe(0);
        expect(wheat.cashCostCurrencies).not.toContain('EUR');
        expect(wheat.cashCostCurrencies).not.toContain('UNKNOWN');
    });

    it('computes a real net worth figure when cash costs share a single currency matching the price currency', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', areaM2: 10_000, plannedYieldKgPerHa: 3000 })]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockDb.costEntry.findMany.mockResolvedValue([
            { id: 'pay-1', category: 'PAYROLL', amount: 100, currency: 'BGN', plantingId: 'p-1', seasonId: null },
        ]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'BGN', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        // An ALL-LEV farm, which is the case this title names and the clearest
        // thing #2793 restored. Both sides stay in lev — nothing is converted
        // and nothing is relabelled — so the figure is coherent in the farm's
        // own currency: standing crop 3 t × 250 = 750, cash cost 100, net 650.
        //
        // Between #2546 and #2793 both sides converted at the peg and this
        // asserted `3 * eur(250) - eur(100)` with `cashCostCurrencies: ['EUR']`.
        // Both eras satisfy the title; what matters is that the two sides moved
        // TOGETHER, because a converted asset side against a raw cost side is
        // the 1.95583x overstatement every docblock in this area warns about.
        expect(wheat.netAssetPosition).toBeCloseTo(750, 2);
        expect(wheat.cashCostCurrencies).toEqual(['BGN']);
        expect(wheat.priceCurrency).toBe('BGN');
        expect(wheat.netWorth).toBeCloseTo(650, 2);
        expect(wheat.netWorthUnavailableReason).toBeNull();
    });

    it('refuses to blend currencies into net worth — null with a stated reason on mismatch', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', plannedYieldKgPerHa: 3000 })]);
        mockGetCostRollupByPlanting.mockResolvedValue({
            rows: [{ plantingId: 'p-1', logEntryCost: 100, logEntryCurrencies: ['EUR'] }],
            truncated: false,
            unvalued: { noUnitCost: 0, unitMismatch: 0 },
        });
        // USD, not BGN — and the change of currency IS the change in contract.
        // A lev price against euro costs now COMPUTES: the price converts, so
        // both sides are euro and the peg makes them addable. The refusal still
        // exists for the case where it is the truth — a currency this product
        // has no rate for.
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'USD', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.netWorth).toBeNull();
        expect(wheat.netWorthUnavailableReason).toMatch(/EUR/);
        expect(wheat.netWorthUnavailableReason).toMatch(/USD/);
    });

    it('subtracts cost that arrived with NO currency at all — the journal-entered case', async () => {
        // The regression this pins: cost-rollup's `addCurrency` skips nulls,
        // and `LogEntry.costCurrency` is null for every entry the journal UI
        // creates. So a real magnitude arrives with an EMPTY currency set —
        // the ordinary case for a farm that records spend in the journal and
        // has no lease or payroll rows.
        //
        // finalizeRow used to answer that shape with `netWorth =
        // netAssetPosition`, dropping the cost entirely. Nothing in here
        // could see it: the figure is internally consistent, and it only
        // became visible once /grain/calculator rendered cashCostTotal
        // beside it.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({
            rows: [{ plantingId: 'p-1', logEntryCost: 100, logEntryCurrencies: [] }],
            truncated: false,
            unvalued: { noUnitCost: 0, unitMismatch: 0 },
        });
        // A EURO price since #2793, and the change is not cosmetic. An
        // unrecorded cost currency counts as EURO by the owner's ruling, so a
        // LEV price would now put the two sides in different currencies and
        // the comparison would refuse with `COST_PRICE_CURRENCY_MISMATCH` —
        // the right answer to a question this case is not asking. It worked
        // with a lev price only while the peg converted the asset side onto
        // the cost side's currency.
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.cashCostCurrencies).toEqual([]);
        // UNCONVERTED on both sides: nothing in this product converts a
        // currency any more, and an unrecorded one is a missing LABEL rather
        // than an unknown unit.
        expect(wheat.cashCostTotal).toBe(100);
        expect(wheat.netAssetPosition).toBeCloseTo(750, 2);
        // 750 − 100. The bug returned 750 here.
        expect(wheat.netWorth).toBeCloseTo(750 - 100, 2);
        expect(wheat.netWorthUnavailableReason).toBeNull();
    });

    it('still returns the asset position when there is genuinely no cost', async () => {
        // Same empty-currency shape, zero magnitude — the case the old
        // branch was written for. Subtracting 0 keeps it correct, so the
        // fix above must not have turned this into a refusal.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: false, unvalued: { noUnitCost: 0, unitMismatch: 0 } });
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'BGN', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.cashCostTotal).toBe(0);
        expect(wheat.netWorth).toBeCloseTo(750, 2);
        expect(wheat.netWorthUnavailableReason).toBeNull();
    });

    it('reports the CANONICAL price currency, folding a euro SPELLING', async () => {
        // The gap a mutation found: nothing asserted `priceCurrency`, so
        // reporting the RAW code passed every other test in this file. The
        // label and the figures beside it have to agree —
        // `standingCropValue`, `grainOnHandValue`, `netAssetPosition` and
        // `netWorth` are all in the price's currency, and a client rendering
        // the wrong symbol against them is wrong in the reader's head rather
        // than in the arithmetic. Same defect as relabelling an amount, one
        // field along.
        //
        // The fixture is `'EURO'` rather than `'BGN'` since #2793. A lev price
        // is no longer folded OR converted, so it now behaves exactly like the
        // USD case below and would have made this a duplicate of it; the euro
        // spellings are what `canonicalCostCurrency` still folds, and a
        // price stored `'EURO'` against costs stored `'EUR'` is the farm shape
        // that made the comparison refuse in the first place.
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', plannedYieldKgPerHa: 3000 })]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'EURO', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);
        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;

        expect(wheat.priceCurrency).toBe('EUR');
        // 3 t × 250, unconverted — folding a SPELLING changes no figure, which
        // is the difference between this and the peg conversion it replaced.
        expect(wheat.standingCropValue).toBeCloseTo(750, 2);
    });

    it('keeps a FOREIGN price currency as its own code, and does NOT convert the amount', async () => {
        // The other direction, and the reason the FOREIGN branch exists. There
        // is no FX table in this product, so converting a dollar price would
        // invent a rate — the amount stays raw, the code stays 'USD', and the
        // currency comparison downstream refuses to produce a net worth.
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', plannedYieldKgPerHa: 3000 })]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'USD', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);
        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;

        expect(wheat.priceCurrency).toBe('USD');
        // RAW: 3 t x 250, and no code anywhere may turn it into euro.
        expect(wheat.standingCropValue).toBe(750);
    });

    it('names a commodity touched by the calculation with no market price at all', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', plannedYieldKgPerHa: 3000 })]);
        // No market reference registered for wheat.

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.standingCropValue).toBeNull();
        expect(wheat.netWorth).toBeNull();
        expect(wheat.netWorthUnavailableReason).toContain('wheat');
        expect(result.exclusions.commoditiesWithNoPrice.map((e) => e.id)).toEqual(['wheat']);
    });
});

describe('getGrainNetWorth — divergence from ATTRIBUTED_CROP_COST (the fourth-metric pin)', () => {
    it('differs from getCostRollupByPlanting\'s total for the same season when payroll AND rent are present', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, parcelId: 'parcel-1', cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'wheat' } } }),
        ]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-1',
                rentAmount: 50,
                rentUnit: '€/дка',
                rentUnitRaw: '€/дка',
                parcel: { areaHa: 1 },
            },
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            // `'EURO'`, not `'BGN'`: this case is about WHICH TERMS of the
            // composite move, and since #2793 a lev payroll row would be
            // withheld from `cashCostTotal` entirely rather than converted,
            // which tests the refusal instead of the composition.
            { id: 'pay-1', category: 'PAYROLL', amount: 40, currency: 'EURO', plantingId: 'p-1', seasonId: null },
        ]);
        const rollupRows = [{ plantingId: 'p-1', logEntryCost: 100, logEntryCurrencies: ['EUR'] }];
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: rollupRows, truncated: false });

        const result = await netWorthResult(ctx, { seasonId: 's-1' });

        const rollupTotal = rollupRows.reduce((sum, r) => sum + r.logEntryCost, 0);
        const netWorthTotal = result.rows.reduce((sum, r) => sum + r.cashCostTotal, 0);

        expect(rollupTotal).toBe(100);
        // A COMPOSITE, and which terms move is the whole content of this
        // assertion. NOTHING converts now: the rent is `€/дка`, the payroll is
        // euro under another spelling, and the reused attributed cost arrives
        // from cost-rollup already in euro — so the total is a plain sum of
        // three euro figures.
        //
        // This comment has been wrong twice in the other direction, which is
        // why the terms are written out rather than collapsed to 640. It said
        // "only the RENT converts" (true until #2546), then "the rent converts
        // and the payroll converts too" (true until #2793). A sum that is
        // right for the wrong reasons looks identical to one that is right.
        expect(netWorthTotal).toBeCloseTo(100 + 40 + 500, 10);
        expect(netWorthTotal).not.toBe(rollupTotal);
        expect(mockGetCostRollupByPlanting).toHaveBeenCalledWith(ctx, { seasonId: 's-1', take: 2000 });
    });

    it('matches getCostRollupByPlanting\'s total when no payroll or rent is present', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1' })]);
        const rollupRows = [{ plantingId: 'p-1', logEntryCost: 100, logEntryCurrencies: ['EUR'] }];
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: rollupRows, truncated: false });

        const result = await netWorthResult(ctx);

        const rollupTotal = rollupRows.reduce((sum, r) => sum + r.logEntryCost, 0);
        const netWorthTotal = result.rows.reduce((sum, r) => sum + r.cashCostTotal, 0);
        expect(netWorthTotal).toBe(rollupTotal);
    });
});

describe('getGrainNetWorth — access control + truncation', () => {
    it('rejects a context without read permission', async () => {
        const noRead = makeRequestContext('READER', {
            tenantId: 'tenant-1',
            permissions: { canRead: false, canWrite: false, canAdmin: false, canAudit: false, canExport: false },
        });
        await expect(getGrainNetWorth(noRead)).rejects.toThrow();
    });

    it('propagates truncation from either the tenant reads or the cost rollup', async () => {
        mockGetCostRollupByPlanting.mockResolvedValue({ rows: [], truncated: true });
        const result = await netWorthResult(ctx);
        expect(result.truncated).toBe(true);
    });

    it('propagates truncation from the read of used stock', async () => {
        mockGetStockUseCost.mockResolvedValue({ shares: [], capped: true });
        const result = await netWorthResult(ctx);
        expect([result.truncated, result.stockUse.capped]).toEqual([true, true]);
    });

    it('every batched findMany is bounded with take', async () => {
        await netWorthResult(ctx);
        for (const call of mockDb.planting.findMany.mock.calls) expect(call[0].take).toBeGreaterThan(0);
        for (const call of mockDb.inventoryLot.findMany.mock.calls) expect(call[0].take).toBeGreaterThan(0);
        for (const call of mockDb.parcelLease.findMany.mock.calls) expect(call[0].take).toBeGreaterThan(0);
        for (const call of mockDb.costEntry.findMany.mock.calls) expect(call[0].take).toBeGreaterThan(0);
    });
});

describe('getGrainNetWorth — unvalued consumptions', () => {
    it('counts a use on each crop it touched, and once for the farm', async () => {
        // A use shared by two crops lacks a price on both, and is still one
        // use: summing the rows would report more of them than exist.
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', plannedYieldKgPerHa: 3000 })]);
        const shared = stockShare({ amount: null, unpricedReason: 'noUnitCost' });
        const mismatch = () => stockShare({ amount: null, unpricedReason: 'unitMismatch' });
        mockGetStockUseCost.mockResolvedValue({
            shares: [
                shared,
                // The same crop again, through a second planting: still one.
                stockShare({ ...shared, plantingId: 'p-2' }),
                stockShare({ ...shared, plantingId: 'p-3', commodity: 'maize' }),
                mismatch(),
                mismatch(),
            ],
            capped: false,
        });

        const result = await netWorthResult(ctx);
        const row = (c: string) => result.rows.find((r) => r.commodity === c)!;

        expect([row('wheat').unvaluedNoUnitCost, row('wheat').unvaluedUnitMismatch]).toEqual([1, 2]);
        expect([row('maize').unvaluedNoUnitCost, row('maize').unvaluedUnitMismatch]).toEqual([1, 0]);
        expect(result.unvalued).toEqual({ noUnitCost: 1, unitMismatch: 2 });
        expect(result.stockUse.unpriced.count).toBe(3);
    });

    it('reports zeroes when every consumption was valued', async () => {
        const result = await netWorthResult(ctx);
        expect(result.unvalued).toEqual({ noUnitCost: 0, unitMismatch: 0 });
    });

    it('does NOT change cashCostTotal or netWorth — a disclosure, not a recalculation', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetStockUseCost.mockResolvedValue({
            shares: [
                stockShare({ amount: 100 }),
                stockShare({ amount: null, unpricedReason: 'noUnitCost' }),
                stockShare({ amount: null, unpricedReason: 'unitMismatch' }),
            ],
            capped: false,
        });
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);
        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;

        // Two uses without a price, and the money is untouched: 750 − 100.
        expect(wheat.cashCostTotal).toBe(100);
        expect(wheat.netWorth).toBe(650);
        expect(wheat.netWorthUnavailableReason).toBeNull();
    });
});

// ─────────────────────────────────────────────────────────────────────
// The double-count rule.
//
// `src/lib/grain/cost-metrics.ts` exists because three incompatible
// definitions of "cost" once shipped under one word. Wiring CostEntry
// into this module can recreate that in a single line, so the rule is
// pinned by EXECUTING tests rather than a comment:
//
//   • crop cost stays CONSUMPTION-based (stock-use-cost reads only
//     CONSUMPTION movements; RECEIPT is excluded as working capital);
//   • an INPUT-category CostEntry is a PURCHASE and reaches CASH-OUT
//     only — counting it as cost too bills the same sack of fertiliser
//     once when bought and again when applied;
//   • PAYROLL has no consumption path, so it DOES reach cost.
// ─────────────────────────────────────────────────────────────────────

function costEntry(over: Record<string, unknown> = {}) {
    return {
        id: 'ce-1',
        category: 'FERTILIZER',
        amount: 500,
        // EUR, which is the CANONICAL currency, so a test whose subject is not
        // currency does not quietly depend on the peg. This defaulted to 'BGN'
        // and every amount here passed through unconverted — true until
        // #2546 made the usecase divide a lev amount by BGN_PER_EUR, at which
        // point forty assertions about category routing, allocation arithmetic
        // and crop resolution started failing on an exchange rate none of them
        // is about.
        //
        // Rewriting those expectations to the converted figure was the other
        // option and is worse: `383.47` is a magic number whose derivation
        // lives in a constant two files away, and it would make a routing test
        // red if the peg ever moved.
        //
        // Every test that IS about currency passes `currency` explicitly —
        // the mixing, FOREIGN and unrecorded-currency cases all use inline
        // literals — so this default cannot weaken them.
        currency: 'EUR',
        plantingId: null,
        seasonId: null,
        // Both present because the REAL row always has them (#1530). The basis
        // check short-circuits before anything reads `incurredOn`, so omitting
        // it was safe — and a double that cannot produce the shape the code
        // actually receives is a double that cannot catch the next change to it.
        allocationBasis: 'TARGET',
        commodityCanonical: null,
        incurredOn: new Date('2026-03-01T00:00:00Z'),
        ...over,
    };
}

/** A farmer-typed per-crop cost — #1530's fourth `cashCostTotal` term. */
function typedCropCost(over: Record<string, unknown> = {}) {
    return costEntry({
        id: 'ce-crop',
        allocationBasis: 'CROP',
        commodityCanonical: 'wheat',
        amount: 48_000,
        ...over,
    });
}

/** Fertiliser measured on wheat — the kind `typedCropCost` types. */
const USED_ON_WHEAT = { shares: [stockShare({ amount: 31_200 })], capped: false };

describe('getGrainNetWorth — the farmer\'s own per-crop cost (#1530)', () => {
    it('reaches cashCostTotal as its OWN slice, not folded into attributed', () => {
        // The defect: `cashCostTotal` took CostEntry only for PAYROLL, so a
        // лв/дка figure typed against wheat was stored, listed on the costs
        // page, and absent from every per-commodity cost, margin and
        // break-even figure. Reported as its own term because every surface
        // printing the total prints the slices beside it.
        mockDb.costEntry.findMany.mockResolvedValue([typedCropCost()]);

        return netWorthResult(ctx).then((result) => {
            const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
            expect(wheat.typedCropCost).toBe(48_000);
            expect(wheat.attributedCropCost).toBe(0);
            expect(wheat.cashCostTotal).toBe(48_000);
        });
    });

    it('REPLACES the measured use of the same kind, crop AND season', async () => {
        // The owner's exclusivity ruling, with the typed figure winning. The
        // sum of the two (79 200) is the number this must NOT produce.
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1' })]);
        mockGetStockUseCost.mockResolvedValue(USED_ON_WHEAT);
        mockDb.costEntry.findMany.mockResolvedValue([typedCropCost({ seasonId: 's-1' })]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.typedCropCost).toBe(48_000);
        expect(wheat.attributedCropCost).toBe(0);
        expect(wheat.cashCostTotal).toBe(48_000);
        // Reported, not silent: a total that quietly stopped counting measured
        // consumption reads exactly like a farm that recorded none.
        expect(result.exclusions.consumptionSupersededByTyped.map((e) => e.id)).toEqual(['p-1']);
        expect(result.stockUse.replacedByTyped).toEqual([
            { commodity: 'wheat', category: 'FERTILIZER', amount: 31_200 },
        ]);
        expect(result.stockUse.total).toBe(31_200);
    });

    it('does NOT replace a DIFFERENT kind of use', async () => {
        // Owner request 2026-12-24. Until then a typed fuel bill took the
        // measured fertiliser and seed of that crop out of the figure too.
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1' })]);
        mockGetStockUseCost.mockResolvedValue({
            shares: [stockShare({ amount: 300 }), stockShare({ amount: 200, category: 'SEED' })],
            capped: false,
        });
        mockDb.costEntry.findMany.mockResolvedValue([
            typedCropCost({ category: 'FERTILIZER', amount: 1000, seasonId: 's-1' }),
            typedCropCost({ id: 'ce-fuel', category: 'FUEL', amount: 50, seasonId: 's-1' }),
        ]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.stockUseByCategory).toEqual([{ category: 'SEED', amount: 200 }]);
        expect(wheat.cashCostTotal).toBe(1000 + 50 + 200);
        expect(result.stockUse.replacedByTyped).toEqual([
            { commodity: 'wheat', category: 'FERTILIZER', amount: 300 },
        ]);
    });

    it('does NOT replace money typed on a journal entry, which names no kind', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1' })]);
        mockGetCostRollupByPlanting.mockResolvedValue({
            rows: [{ plantingId: 'p-1', logEntryCost: 70, logEntryCurrencies: ['EUR'] }],
            truncated: false,
        });
        mockDb.costEntry.findMany.mockResolvedValue([typedCropCost({ amount: 1000, seasonId: 's-1' })]);

        const result = await netWorthResult(ctx);

        expect(result.rows[0]).toMatchObject({ attributedCropCost: 70, cashCostTotal: 1070, stockUseByCategory: [] });
    });

    it('a use with no planting matches on the HARVEST year of the typed cost', async () => {
        // The farm that keeps its crop on the parcel. An October cost and an
        // October use both feed next year's harvest.
        const use = (harvestYear: number) =>
            stockShare({ amount: 40, plantingId: null, seasonId: null, harvestYear });
        mockGetStockUseCost.mockResolvedValue({ shares: [use(2026), use(2027)], capped: false });
        mockDb.costEntry.findMany.mockResolvedValue([
            typedCropCost({ amount: 100, incurredOn: new Date('2026-10-20T00:00:00Z') }),
        ]);

        const result = await netWorthResult(ctx);

        expect(result.rows[0]).toMatchObject({ attributedCropCost: 40, cashCostTotal: 140 });
        expect(result.stockUse.replacedByTyped[0].amount).toBe(40);
        // No planting to name: `replacedByTyped` is what reports it.
        expect(result.exclusions.consumptionSupersededByTyped).toEqual([]);
    });

    it('does NOT supersede a DIFFERENT season', async () => {
        // The reason the key carries the season. A typed 2026 figure must not
        // silence 2025's measured consumption — that would be a cost total
        // quietly dropping a whole year.
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1' })]);
        mockGetStockUseCost.mockResolvedValue(USED_ON_WHEAT);
        mockDb.costEntry.findMany.mockResolvedValue([
            typedCropCost({ seasonId: 's-OTHER' }),
        ]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.attributedCropCost).toBe(31_200);
        expect(wheat.typedCropCost).toBe(48_000);
        expect(wheat.cashCostTotal).toBe(79_200);
        expect(result.exclusions.consumptionSupersededByTyped).toEqual([]);
    });

    it('does NOT supersede a DIFFERENT crop', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1' })]);
        mockGetStockUseCost.mockResolvedValue(USED_ON_WHEAT);
        mockDb.costEntry.findMany.mockResolvedValue([
            typedCropCost({ commodityCanonical: 'maize', seasonId: 's-1' }),
        ]);

        const result = await netWorthResult(ctx);

        expect(result.rows.find((r) => r.commodity === 'wheat')!.attributedCropCost).toBe(31_200);
        expect(result.rows.find((r) => r.commodity === 'maize')!.typedCropCost).toBe(48_000);
    });

    it('TWO typed figures for one crop+season SUM and supersede once', async () => {
        // A farm that split one cost across two invoices. Treating the second
        // as a conflict would refuse a shape farms really have.
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1' })]);
        mockGetStockUseCost.mockResolvedValue(USED_ON_WHEAT);
        mockDb.costEntry.findMany.mockResolvedValue([
            typedCropCost({ id: 'ce-a', amount: 20_000, seasonId: 's-1' }),
            typedCropCost({ id: 'ce-b', amount: 28_000, seasonId: 's-1' }),
        ]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.typedCropCost).toBe(48_000);
        expect(wheat.attributedCropCost).toBe(0);
        expect(result.exclusions.consumptionSupersededByTyped.map((e) => e.id)).toEqual(['p-1']);
    });

    it('NAMES a CROP entry whose commodity does not resolve', async () => {
        // The wire refuses these, so such a row predates the validator or came
        // from a script. Counted because it is money the farm recorded that
        // reaches no figure — the #1530 defect itself.
        mockDb.costEntry.findMany.mockResolvedValue([
            typedCropCost({ commodityCanonical: 'lavender' }),
            typedCropCost({ id: 'ce-null', commodityCanonical: null }),
        ]);

        const result = await netWorthResult(ctx);

        expect(result.exclusions.typedCostNoCommodity.map((e) => e.id).sort()).toEqual([
            'ce-crop',
            'ce-null',
        ]);
    });

    it('carries its CURRENCY into the mixed-currency decision', async () => {
        // A farm whose only non-BGN cost is a typed one would otherwise read
        // as single-currency and get a confident blended total.
        mockDb.costEntry.findMany.mockResolvedValue([typedCropCost({ currency: 'EUR' })]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.typedCropCostCurrencies).toEqual(['EUR']);
        expect(wheat.cashCostCurrencies).toContain('EUR');
    });

    it('does NOT spread across land — no unallocatedToCrop contribution', async () => {
        // The other three bases answer "which land"; this one answers "which
        // crop". A CROP entry reaching the spread would both double-count and
        // leak onto fallow parcels.
        mockDb.parcel.findMany.mockResolvedValue([
            { id: 'pa-1', areaHa: 10, cropType: null },
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([typedCropCost()]);

        const result = await netWorthResult(ctx);

        expect(result.unallocatedToCrop.amount).toBe(0);
        expect(result.rows.find((r) => r.commodity === 'wheat')!.typedCropCost).toBe(48_000);
    });

    it('counts a PAYROLL entry typed for a crop ONCE, on that crop', async () => {
        // `computePayroll` is handed every PAYROLL row and `computeTypedCropCost`
        // every CROP row, and a salary typed for wheat is both. It used to reach
        // `typedCropCost` in full AND be spread by area across every planting,
        // so 48 000 typed for wheat became 96 000 of farm cost, part of it on maize.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1' }),
            planting({
                id: 'p-2',
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } },
            }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([typedCropCost({ category: 'PAYROLL' })]);

        const result = await netWorthResult(ctx);

        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        const maize = result.rows.find((r) => r.commodity === 'maize')!;
        expect(wheat.typedCropCost).toBe(48_000);
        expect(wheat.payrollCost).toBe(0);
        expect(wheat.cashCostTotal).toBe(48_000);
        expect(maize.cashCostTotal).toBe(0);
        expect(result.exclusions.payrollUnattributable).toEqual([]);
    });

    it('does not spread a crop-typed PAYROLL entry over parcels either', async () => {
        // The other road out of `computePayroll`: a farm with no plantings
        // falls back to the crops its parcels name.
        mockDb.parcel.findMany.mockResolvedValue([{ id: 'pa-1', areaHa: 10, cropType: 'maize' }]);
        mockDb.costEntry.findMany.mockResolvedValue([typedCropCost({ category: 'PAYROLL' })]);

        const result = await netWorthResult(ctx);

        expect(result.rows.reduce((sum, r) => sum + r.cashCostTotal, 0)).toBe(48_000);
        expect(result.rows.reduce((sum, r) => sum + r.payrollCost, 0)).toBe(0);
    });
});

describe('getGrainNetWorth — purchases never enter crop cost', () => {
    it('a FERTILIZER entry AND a CONSUMPTION of the same fertiliser counts ONCE', async () => {
        // THE regression this rule exists for. The farm bought 500 of
        // fertiliser and applied 400 of it. Crop cost is the APPLICATION
        // (from the stock ledger); the purchase is cash out. Summing both would
        // report 900 for one sack.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, plannedYieldKgPerHa: 3000 }),
        ]);
        mockGetStockUseCost.mockResolvedValue({ shares: [stockShare({ amount: 400 })], capped: false });
        mockDb.costEntry.findMany.mockResolvedValue([
            costEntry({ category: 'FERTILIZER', amount: 500, plantingId: 'p-1' }),
        ]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);
        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;

        // 400, not 900: the purchase is NOT in crop cost.
        expect(wheat.attributedCropCost).toBe(400);
        expect(wheat.payrollCost).toBe(0);
        expect(wheat.cashCostTotal).toBe(400);
        // …and it IS in cash-out.
        expect(result.cashOut).toEqual([
            { currency: 'EUR', amount: 500, categories: ['FERTILIZER'] },
        ]);
    });

    it.each(['FERTILIZER', 'FUEL', 'SEED', 'PESTICIDE', 'SERVICE', 'OTHER', 'RENT'])(
        'a %s entry moves cash-out but NOT the cost side',
        async (category) => {
            mockDb.planting.findMany.mockResolvedValue([
                planting({ id: 'p-1', areaM2: 10_000, plannedYieldKgPerHa: 3000 }),
            ]);
            mockDb.costEntry.findMany.mockResolvedValue([
                costEntry({ category, amount: 750, plantingId: 'p-1' }),
            ]);
            mockGetMarketReferences.mockResolvedValue(
                new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
            );

            const result = await netWorthResult(ctx);
            const wheat = result.rows.find((r) => r.commodity === 'wheat')!;

            expect(wheat.payrollCost).toBe(0);
            expect(wheat.cashCostTotal).toBe(0);
            expect(result.cashOut[0]).toMatchObject({ amount: 750, categories: [category] });
        },
    );

    it('a PAYROLL entry DOES move the cost side — nothing else records labour', async () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', areaM2: 10_000, plannedYieldKgPerHa: 3000 }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            costEntry({ category: 'PAYROLL', amount: 300, plantingId: 'p-1' }),
        ]);
        mockGetMarketReferences.mockResolvedValue(
            new Map([['wheat', { commodity: 'wheat', pricePerTonne: 250, currency: 'EUR', observedAt: '2026-01-01', source: 'ec-agrifood' }]]),
        );

        const result = await netWorthResult(ctx);
        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;

        expect(wheat.payrollCost).toBe(300);
        expect(wheat.cashCostTotal).toBe(300);
        // Payroll is BOTH: it is a real crop cost and it is money that
        // left the bank.
        expect(result.cashOut[0]).toMatchObject({ amount: 300, categories: ['PAYROLL'] });
    });
});

describe('getGrainNetWorth — cash-out never blends currencies', () => {
    it('groups per currency and sorts deterministically', async () => {
        // No FX table exists in this repo. One blended figure would be a
        // number that reconciles against nothing.
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-1', plannedYieldKgPerHa: 3000 }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            costEntry({ id: 'a', category: 'FUEL', amount: 100, currency: 'EUR' }),
            // `'EURO'` / blank, the spellings that still FOLD, so the first
            // bucket below is a real collapse rather than three codes that
            // never needed collapsing.
            costEntry({ id: 'b', category: 'SEED', amount: 200, currency: 'EURO' }),
            costEntry({ id: 'c', category: 'FUEL', amount: 50, currency: null }),
            // Two rows that must NOT fold, for the same reason and in two
            // currencies — since #2793 lev is on this side of the line, which
            // is what keeps the title of this describe observable. Before it,
            // a BGN+EUR fixture tested the COLLAPSE and only the USD row could
            // show a blend being avoided.
            costEntry({ id: 'd', category: 'SERVICE', amount: 90, currency: 'USD' }),
            costEntry({ id: 'e', category: 'OTHER', amount: 70, currency: 'BGN' }),
        ]);

        const result = await netWorthResult(ctx);

        expect(result.cashOut).toEqual([
            // The lev row keeps its own bucket AND its raw amount, exactly
            // like the dollar one. Sorted first because the buckets are
            // ordered by code.
            { currency: 'BGN', amount: 70, categories: ['OTHER'] },
            // Three euro SPELLINGS in ONE bucket, amounts unchanged:
            // 100 + 200 + 50.
            { currency: 'EUR', amount: 350, categories: ['FUEL', 'SEED'] },
            // There is no rate to convert a dollar with, so converting would
            // invent one.
            { currency: 'USD', amount: 90, categories: ['SERVICE'] },
        ]);
    });

    it('is an empty list when the farm entered nothing', async () => {
        const result = await netWorthResult(ctx);
        expect(result.cashOut).toEqual([]);
    });
});

// ═══════════════════════════════════════════════════════════════════════
//  Selectable cost allocation — CostEntry.allocationBasis
// ═══════════════════════════════════════════════════════════════════════

/**
 * A PAYROLL entry, since payroll is the only category that reaches the
 * cost side. `allocationBasis` defaults to the column's own default.
 */
function payroll(over: Record<string, unknown> = {}) {
    return costEntry({ id: 'pay-1', category: 'PAYROLL', amount: 100, allocationBasis: 'TARGET', ...over });
}

/**
 * `cropType` defaults to null, so every pre-existing call keeps the behaviour
 * it asserted: a parcel with no planting AND no crop named on it stays
 * unattributable exactly as before.
 */
function parcel(id: string, areaHa: number | null, cropType: string | null = null) {
    return { id, areaHa, cropType };
}

/** Money the farm entered, wherever the allocator put it, to the cent. */
function allocatedCents(result: Awaited<ReturnType<typeof getGrainNetWorth>>) {
    const rows = result.rows.reduce((sum, r) => sum + r.payrollCost, 0);
    return Math.round((rows + result.unallocatedToCrop.amount) * 100);
}

const priced = (commodities: string[]) =>
    new Map(
        commodities.map((c) => [
            c,
            { commodity: c, pricePerTonne: 300, currency: 'BGN', observedAt: '2026-01-01', source: 'ec-agrifood' },
        ]),
    );

describe('allocation basis — conservation is the contract', () => {
    it('splits 100.00 over three parcels without losing the odd cent', async () => {
        // Naive per-share rounding reaches the farm total as 99.99. Every
        // downstream figure — cash cost, net worth, margin per decare —
        // inherits that error and none of them can say where it came from.
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('parcel-a', 1),
            parcel('parcel-b', 1),
            parcel('parcel-c', 1),
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-a', parcelId: 'parcel-a', areaM2: 10_000 }),
            planting({ id: 'plant-b', parcelId: 'parcel-b', areaM2: 10_000 }),
            planting({
                id: 'plant-c',
                parcelId: 'parcel-c',
                areaM2: 10_000,
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } },
            }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));

        const result = await netWorthResult(ctx);

        expect(allocatedCents(result)).toBe(10_000);
        // Deterministic, not merely conserved: the odd cent goes to the
        // lexicographically first parcel id, never to whichever row the
        // query happened to return first.
        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        const maize = result.rows.find((r) => r.commodity === 'maize')!;
        expect(wheat.payrollCost).toBe(66.67);
        expect(maize.payrollCost).toBe(33.33);
    });

    it('conserves under every basis, over awkward amounts', async () => {
        for (const basis of ['TARGET', 'HOLDING', 'PARCEL_SUBSET'] as const) {
            for (const amount of [100, 0.01, 999.99, 1_234.56, 7]) {
                resetMocks();
                mockDb.parcel.findMany.mockResolvedValue([
                    parcel('parcel-a', 1.7),
                    parcel('parcel-b', 2.3),
                    parcel('parcel-c', 0.9),
                ]);
                mockDb.planting.findMany.mockResolvedValue([
                    planting({ id: 'plant-a', parcelId: 'parcel-a', areaM2: 17_000 }),
                    planting({ id: 'plant-b', parcelId: 'parcel-b', areaM2: 23_000 }),
                ]);
                mockDb.costEntryAllocationParcel.findMany.mockResolvedValue([
                    { costEntryId: 'pay-1', parcelId: 'parcel-a' },
                    { costEntryId: 'pay-1', parcelId: 'parcel-c' },
                ]);
                mockDb.costEntry.findMany.mockResolvedValue([payroll({ amount, allocationBasis: basis })]);
                mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

                const result = await netWorthResult(ctx);
                expect({ basis, amount, cents: allocatedCents(result) }).toEqual({
                    basis,
                    amount,
                    cents: Math.round(amount * 100),
                });
            }
        }
    });

    it('REDISTRIBUTES when the basis changes and never changes the total', async () => {
        // The same 100.00 read two ways. Under TARGET the denominator is
        // the plantings (2 ha of crop); under HOLDING it is the LAND
        // (3 ha, one of it fallow). Different homes, identical total.
        const fixture = () => {
            mockDb.parcel.findMany.mockResolvedValue([
                parcel('parcel-maize', 1),
                parcel('parcel-wheat', 1),
                parcel('parcel-fallow', 1),
            ]);
            mockDb.planting.findMany.mockResolvedValue([
                planting({
                    id: 'plant-maize',
                    parcelId: 'parcel-maize',
                    areaM2: 10_000,
                    cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } },
                }),
                planting({ id: 'plant-w1', parcelId: 'parcel-wheat', areaM2: 5_000 }),
                planting({ id: 'plant-w2', parcelId: 'parcel-wheat', areaM2: 5_000 }),
            ]);
            mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));
        };

        resetMocks();
        fixture();
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'TARGET' })]);
        const target = await netWorthResult(ctx);

        resetMocks();
        fixture();
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        const holding = await netWorthResult(ctx);

        // TARGET weights PLANTINGS: 1 ha of maize against 1 ha of wheat
        // in two halves ⇒ 50/50, and the fallow parcel does not exist to it.
        expect(target.rows.find((r) => r.commodity === 'maize')!.payrollCost).toBe(50);
        expect(target.rows.find((r) => r.commodity === 'wheat')!.payrollCost).toBe(50);
        expect(target.unallocatedToCrop.amount).toBe(0);

        // HOLDING weights LAND: three parcels, so the fallow one takes a
        // third and the wheat parcel takes one third however many
        // plantings share it — splitting a field must not double what it
        // attracts.
        expect(holding.rows.find((r) => r.commodity === 'maize')!.payrollCost).toBe(33.33);
        expect(holding.rows.find((r) => r.commodity === 'wheat')!.payrollCost).toBe(33.33);
        // The odd cent goes to `parcel-fallow` — first by id, which is the
        // tie-break, and NOT the order the query returned the rows in.
        expect(holding.unallocatedToCrop.amount).toBe(33.34);

        expect(allocatedCents(target)).toBe(allocatedCents(holding));
        expect(allocatedCents(holding)).toBe(10_000);
    });
});

describe('allocation basis — land with no crop', () => {
    it('gives a fallow parcel its share and reports it instead of dropping it', async () => {
        // 5000 over 500 dca of which 300 dca is wheat. The instinct of
        // every allocator already in this file is to `continue` past land
        // with no commodity to charge; that money would leave the report
        // and every per-dca figure would rise with nothing saying why.
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('parcel-cropped', 30),
            parcel('parcel-fallow', 20),
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-wheat', parcelId: 'parcel-cropped', areaM2: 300_000 }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            payroll({ amount: 5000, allocationBasis: 'HOLDING' }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        expect(wheat.payrollCost).toBe(3000);
        expect(result.unallocatedToCrop).toEqual({
            amount: 2000,
            areaHa: 20,
            parcelIds: ['parcel-fallow'],
            currencies: ['EUR'],
        });
        // THE ARITHMETIC PROOF the spread was pure: the same rate either
        // side of the fallow line. Concentrating the fallow share onto the
        // crop would make wheat 16.67 лв/dca against a fallow zero.
        expect(3000 / 30).toBe(result.unallocatedToCrop.amount / result.unallocatedToCrop.areaHa);
        expect(allocatedCents(result)).toBe(500_000);
    });

    it('counts a fallow parcel\'s hectares ONCE across several spread costs', async () => {
        // Area is the denominator of the rate check above. Adding the same
        // parcel's hectares once per entry would inflate it silently.
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('parcel-cropped', 30),
            parcel('parcel-fallow', 20),
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-wheat', parcelId: 'parcel-cropped', areaM2: 300_000 }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            payroll({ id: 'pay-1', amount: 5000, allocationBasis: 'HOLDING' }),
            payroll({ id: 'pay-2', amount: 2500, allocationBasis: 'HOLDING' }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.unallocatedToCrop.areaHa).toBe(20);
        expect(result.unallocatedToCrop.amount).toBe(3000);
        expect(allocatedCents(result)).toBe(750_000);
    });

    it('treats a parcel whose only crop has no canonical commodity as fallow', async () => {
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-a', 1), parcel('parcel-b', 1)]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-known', parcelId: 'parcel-a', areaM2: 10_000 }),
            planting({
                id: 'plant-unknown',
                parcelId: 'parcel-b',
                areaM2: 10_000,
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: null } },
            }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.rows[0].payrollCost).toBe(50);
        expect(result.unallocatedToCrop.parcelIds).toEqual(['parcel-b']);
        expect(allocatedCents(result)).toBe(10_000);
    });

    it('splits evenly across a holding whose parcels all have no recorded area', async () => {
        // Dropping the cost is the silent failure mode; an even split is a
        // stated one. `computeAreaWeights` is the ONE weighting rule, so
        // its zero-area fallback has to survive the parcel path too.
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('parcel-a', null),
            parcel('parcel-b', null),
            parcel('parcel-c', null),
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-a', parcelId: 'parcel-a', areaM2: null }),
            planting({ id: 'plant-b', parcelId: 'parcel-b', areaM2: null }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.rows[0].payrollCost).toBe(66.67);
        expect(result.unallocatedToCrop.amount).toBe(33.33);
        expect(allocatedCents(result)).toBe(10_000);
    });

    it('reports money rent on an unplanted parcel instead of dropping it', async () => {
        // This one is not new behaviour bolted on: it is the same idea
        // arriving where money already went missing. The lease was named
        // in an exclusion list, which said THAT rent was unattributed and
        // never HOW MUCH.
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-idle', 10)]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-idle',
                rentAmount: 5,
                rentUnit: '€/дка',
                rentUnitRaw: null,
                parcel: { areaHa: 10 },
            },
        ]);

        const result = await netWorthResult(ctx);

        // 5 €/дка × 10 дка/ха × 10 ха = 500.
        expect(result.unallocatedToCrop.amount).toBe(500);
        // THE FIX (#2397 follow-up). This asserted `['UNKNOWN']` — the
        // sentinel was applied to any money rent regardless of unit, which is
        // what made every farm with cash rent read as mixed-currency and had
        // `Калкулатор` withhold cost and margin per дка. A `лв/дка` lease now
        // resolves to EUR at the peg and says so.
        expect(result.unallocatedToCrop.currencies).toEqual(['EUR']);
        expect(result.exclusions.leasesUnattributed.map((e) => e.id)).toEqual(['lease-1']);
    });
});

describe('allocation basis — a chosen subset of parcels', () => {
    it('spreads over exactly the chosen parcels, and no others', async () => {
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('parcel-a', 1),
            parcel('parcel-b', 1),
            parcel('parcel-untouched', 1),
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-a', parcelId: 'parcel-a', areaM2: 10_000 }),
            planting({
                id: 'plant-b',
                parcelId: 'parcel-b',
                areaM2: 10_000,
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } },
            }),
            planting({
                id: 'plant-untouched',
                parcelId: 'parcel-untouched',
                areaM2: 10_000,
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'barley' } },
            }),
        ]);
        mockDb.costEntryAllocationParcel.findMany.mockResolvedValue([
            { costEntryId: 'pay-1', parcelId: 'parcel-a' },
            { costEntryId: 'pay-1', parcelId: 'parcel-b' },
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'PARCEL_SUBSET' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize', 'barley']));

        const result = await netWorthResult(ctx);

        expect(result.rows.find((r) => r.commodity === 'wheat')!.payrollCost).toBe(50);
        expect(result.rows.find((r) => r.commodity === 'maize')!.payrollCost).toBe(50);
        expect(result.rows.find((r) => r.commodity === 'barley')!.payrollCost).toBe(0);
        expect(allocatedCents(result)).toBe(10_000);
    });

    it('reports an entry whose chosen parcels have all gone rather than allocating to nothing', async () => {
        // A subset whose parcels were deleted resolves to no land. Reading
        // that as an allocation would silently drop the cost; it is named
        // in the same list an unattributable payroll row has always used.
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-live', 1)]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-live', parcelId: 'parcel-live', areaM2: 10_000 }),
        ]);
        mockDb.costEntryAllocationParcel.findMany.mockResolvedValue([
            { costEntryId: 'pay-1', parcelId: 'parcel-deleted' },
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'PARCEL_SUBSET' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.rows[0].payrollCost).toBe(0);
        expect(result.exclusions.payrollUnattributable.map((e) => e.id)).toEqual(['pay-1']);
    });
});

describe('allocation basis — existing rows keep their meaning', () => {
    it('allocates a TARGET row exactly as it did before the column existed', async () => {
        // The migration test. A row written before `allocationBasis`
        // reads as TARGET (the column default), and a row whose basis the
        // projection never saw must behave identically — otherwise every
        // historical figure moves on deploy. Parcels are present and
        // deliberately weighted so that a HOLDING reading would differ.
        const fixture = () => {
            mockDb.parcel.findMany.mockResolvedValue([
                parcel('parcel-big', 9),
                parcel('parcel-small', 1),
            ]);
            mockDb.planting.findMany.mockResolvedValue([
                planting({ id: 'plant-a', parcelId: 'parcel-small', areaM2: 10_000 }),
                planting({
                    id: 'plant-b',
                    parcelId: 'parcel-big',
                    areaM2: 10_000,
                    cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } },
                }),
            ]);
            mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));
        };

        resetMocks();
        fixture();
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'TARGET' })]);
        const explicit = await netWorthResult(ctx);

        resetMocks();
        fixture();
        // A projection with no basis column at all — the pre-migration shape.
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: undefined })]);
        const legacy = await netWorthResult(ctx);

        // Pro-rata by PLANTING area, both equal ⇒ 50/50, and the 9-ha
        // parcel's weight is nowhere in it.
        for (const result of [explicit, legacy]) {
            expect(result.rows.find((r) => r.commodity === 'wheat')!.payrollCost).toBe(50);
            expect(result.rows.find((r) => r.commodity === 'maize')!.payrollCost).toBe(50);
            expect(result.unallocatedToCrop.amount).toBe(0);
        }
    });

    it('keeps honouring a direct plantingId link under TARGET', async () => {
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-a', 1), parcel('parcel-b', 1)]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-a', parcelId: 'parcel-a', areaM2: 10_000 }),
            planting({
                id: 'plant-b',
                parcelId: 'parcel-b',
                areaM2: 10_000,
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } },
            }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ plantingId: 'plant-a' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));

        const result = await netWorthResult(ctx);

        expect(result.rows.find((r) => r.commodity === 'wheat')!.payrollCost).toBe(100);
        expect(result.rows.find((r) => r.commodity === 'maize')!.payrollCost).toBe(0);
        // A direct link is a MEASUREMENT, not an apportionment.
        expect(result.rows.find((r) => r.commodity === 'wheat')!.payrollAllocated).toBe(false);
    });
});

describe('allocation basis — a spread share says it is allocated', () => {
    it('marks a HOLDING spread ALLOCATED in the shared uncertainty vocabulary', async () => {
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-a', 1)]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-a', parcelId: 'parcel-a', areaM2: 10_000 }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        expect(wheat.payrollAllocated).toBe(true);
        // The SAME word payroll's own pro-rata share already carries — a
        // spread cost must never read as a measurement.
        expect(costUncertainty(wheat)).toBe('allocated');
    });
});

describe('imputed land charge — beside the cash cost, never inside it', () => {
    function ownedAndLeased() {
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-owned', 10), parcel('parcel-leased', 10)]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-leased',
                rentAmount: 5, // 5 €/дка ⇒ 50 €/ха
                rentUnit: '€/дка',
                rentUnitRaw: null,
                parcel: { areaHa: 10 },
            },
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-owned', parcelId: 'parcel-owned', areaM2: 100_000 }),
            planting({ id: 'plant-leased', parcelId: 'parcel-leased', areaM2: 100_000 }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));
    }

    it('prices owned land at the rate the farm\'s own leases establish', async () => {
        ownedAndLeased();

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        // The shape is still pinned exactly — an extra field would be a new
        // claim nobody reviewed — but `perHa` is compared with a tolerance.
        // It is a RATE, and the code divides by the peg in a different order
        // from this expression, so the two differ in the last binary digit.
        // Writing the code's exact order here would make the test a copy of
        // the implementation rather than a statement about it.
        expect(Object.keys(result.imputedLandCharge ?? {}).sort()).toEqual([
            'areaHa', 'perHa', 'refusalCode', 'totalAmount',
        ]);
        expect(result.imputedLandCharge).toMatchObject({
            areaHa: 10,
            totalAmount: 500,
            refusalCode: null,
        });
        expect(result.imputedLandCharge?.perHa).toBeCloseTo(500 / 10, 9);
        expect(wheat.imputedLandCharge).toBe(500);
        expect(wheat.imputedLandChargeAreaHa).toBe(10);
        expect(wheat.imputedLandChargePerHa).toBeCloseTo(500 / 10, 10);
    });

    it('does NOT enter cashCostTotal, and does not move net worth', async () => {
        // No new named metric was registered INSIDE the cost side, so the
        // three printed slices must still be the whole of the printed
        // total. `assertNetWorthInvariants` asserts the composition for
        // every row already; this states the consequence in one place.
        ownedAndLeased();

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        // Only the real lease is cash: 50 лв/ха × 10 ха = 500. The farm
        // also owns 10 ha worth another 500 in opportunity cost, and the
        // total stays 500 — not 1000.
        expect(wheat.rentCostMoneyAmount).toBe(500);
        expect(wheat.cashCostTotal).toBe(500);
        expect(wheat.imputedLandCharge).toBe(500);
        expect(wheat.cashCostTotal).toBe(
            Math.round((wheat.attributedCropCost + wheat.rentCostMoneyAmount + wheat.payrollCost) * 100) / 100,
        );
    });

    it('does not enter netWorth either', async () => {
        // Same rate, but the leased parcel carries no crop, so no rent
        // lands on the row and net worth is computable. The imputed charge
        // is 500 and the net is the asset position minus a cash cost of
        // zero — the charge is beside the arithmetic, not in it.
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-owned', 10), parcel('parcel-idle', 10)]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-idle',
                rentAmount: 5,
                rentUnit: '€/дка',
                rentUnitRaw: null,
                parcel: { areaHa: 10 },
            },
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-owned', parcelId: 'parcel-owned', areaM2: 100_000 }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);
        const wheat = result.rows[0];

        expect(wheat.imputedLandCharge).toBe(500);
        expect(wheat.cashCostTotal).toBe(0);
        expect(wheat.netWorth).toBe(wheat.netAssetPosition);
    });

    it('refuses, rather than zeroing, when the farm has no money lease to observe', async () => {
        // A zero would say owned land is free, which is the whole defect.
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-owned', 10)]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-owned', parcelId: 'parcel-owned', areaM2: 100_000 }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.rows[0].imputedLandCharge).toBeNull();
        expect(result.rows[0].imputedLandChargeRefusalCode).toBe('NO_OBSERVED_RENT_RATE');
        expect(result.imputedLandCharge.refusalCode).toBe('NO_OBSERVED_RENT_RATE');
        expect(result.imputedLandCharge.totalAmount).toBeNull();
    });

    it('ignores produce rent when observing a rate', async () => {
        // кг/дка priced into money needs a grain price, which would make
        // the opportunity cost of a field move with this week's market.
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-owned', 10), parcel('parcel-leased', 10)]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-produce',
                parcelId: 'parcel-leased',
                rentAmount: 60,
                rentUnit: 'кг/дка',
                rentUnitRaw: null,
                parcel: { areaHa: 10 },
            },
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-owned', parcelId: 'parcel-owned', areaM2: 100_000 }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.imputedLandCharge.perHa).toBeNull();
        expect(result.rows[0].imputedLandChargeRefusalCode).toBe('NO_OBSERVED_RENT_RATE');
    });

    it('charges nothing for a crop grown entirely on leased land', async () => {
        // Leased land already carries real rent; imputing on top would
        // bill the same hectare twice.
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-leased', 10)]);
        mockDb.parcelLease.findMany.mockResolvedValue([
            {
                id: 'lease-1',
                parcelId: 'parcel-leased',
                rentAmount: 5,
                rentUnit: '€/дка',
                rentUnitRaw: null,
                parcel: { areaHa: 10 },
            },
        ]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-leased', parcelId: 'parcel-leased', areaM2: 100_000 }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.rows[0].imputedLandChargeAreaHa).toBe(0);
        expect(result.rows[0].imputedLandCharge).toBe(0);
        expect(result.rows[0].imputedLandChargeRefusalCode).toBeNull();
    });
});

describe('allocation basis — query shape', () => {
    it('reads the land once, and the chosen parcels in ONE batched call', async () => {
        // D1 bans a read inside a loop. Two entries with different subsets
        // must still be one `costEntryId IN (…)` read, not one per entry.
        mockDb.parcel.findMany.mockResolvedValue([parcel('parcel-a', 1), parcel('parcel-b', 1)]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-a', parcelId: 'parcel-a', areaM2: 10_000 }),
            planting({ id: 'plant-b', parcelId: 'parcel-b', areaM2: 10_000 }),
        ]);
        mockDb.costEntryAllocationParcel.findMany.mockResolvedValue([
            { costEntryId: 'pay-1', parcelId: 'parcel-a' },
            { costEntryId: 'pay-2', parcelId: 'parcel-b' },
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            payroll({ id: 'pay-1', allocationBasis: 'PARCEL_SUBSET' }),
            payroll({ id: 'pay-2', allocationBasis: 'PARCEL_SUBSET' }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        await netWorthResult(ctx);

        expect(mockDb.parcel.findMany).toHaveBeenCalledTimes(1);
        expect(mockDb.costEntryAllocationParcel.findMany).toHaveBeenCalledTimes(1);
        expect(mockDb.costEntryAllocationParcel.findMany.mock.calls[0][0].where.costEntryId).toEqual({
            in: ['pay-1', 'pay-2'],
        });
    });

    it('does not read allocation parcels at all when no entry chose a subset', async () => {
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        await netWorthResult(ctx);
        expect(mockDb.costEntryAllocationParcel.findMany).not.toHaveBeenCalled();
    });

    it('bounds both new reads and discloses truncation', async () => {
        // A truncated parcel page silently shrinks an allocation's
        // denominator. It has to reach the same disclosure every other
        // capped read does.
        mockDb.parcel.findMany.mockResolvedValue(
            Array.from({ length: 5001 }, (_, i) => parcel(`parcel-${i}`, 1)),
        );

        const result = await netWorthResult(ctx);

        expect(mockDb.parcel.findMany.mock.calls[0][0].take).toBe(5001);
        expect(result.truncated).toBe(true);
    });
});

/**
 * A parcel with no planting is attributed through its OWN `Parcel.cropType`.
 *
 * Owner ruling 2026-10-09 (#1512): per parcel, the plantings on it if it has
 * any, else the parcel itself. This is what makes a spread attributable on a
 * real farm — production carries 1 CropType, 1 CropPlan and 1 Planting, all
 * sample data, against 4 live parcels holding 1386.8 дка of crop, so before
 * this every spread was 100% unattributable.
 */
describe('parcel cropType fallback — plantings if any, else the parcel', () => {
    it('attributes a parcel with a crop and NO planting to that crop', async () => {
        mockDb.parcel.findMany.mockResolvedValue([parcel('p-maize', 10, 'Maize')]);
        mockDb.planting.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['maize']));

        const result = await netWorthResult(ctx);

        const maize = result.rows.find((r) => r.commodity === 'maize');
        expect(maize?.payrollCost).toBe(100);
        // Nothing left over: the parcel was attributed, not reported idle.
        expect(result.unallocatedToCrop.amount).toBe(0);
        expect(allocatedCents(result)).toBe(10_000);
    });

    it('resolves the CAPITALISED values the crop picker actually persists', async () => {
        // The regression this guards is a one-word change. `resolveCanonical`
        // wraps `isCanonicalCommodity`, an exact match against lowercase
        // slugs, and the picker persists 'Wheat' / 'Canola' / 'Maize'. Using
        // it here — mirroring the call three lines above in the source, which
        // is correct for `CropType.commodityCanonical` — resolves NOTHING on
        // any farm and makes this whole fallback inert while staying green.
        //
        // 'Canola' is the sharper half: the picker and the market vocabulary
        // disagree on the WORD, not just the case, and only COMMODITY_ALIASES
        // carries canola → rapeseed.
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('p-w', 10, 'Wheat'),
            parcel('p-c', 10, 'Canola'),
        ]);
        mockDb.planting.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'rapeseed']));

        const result = await netWorthResult(ctx);

        expect(result.rows.find((r) => r.commodity === 'wheat')?.payrollCost).toBe(50);
        expect(result.rows.find((r) => r.commodity === 'rapeseed')?.payrollCost).toBe(50);
        expect(result.unallocatedToCrop.amount).toBe(0);
    });

    it('prefers the PLANTING over the parcel crop, so neither is double-counted', async () => {
        // The per-parcel half of the owner's ruling. A farm-level fallback
        // would take this parcel twice — once through its planting and once
        // through its cropType — and the two would disagree about which crop.
        // The planting is the more specific record and wins.
        mockDb.parcel.findMany.mockResolvedValue([parcel('p-1', 10, 'Maize')]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-1', parcelId: 'p-1', areaM2: 100_000 }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));

        const result = await netWorthResult(ctx);

        // `planting()` defaults to wheat, so the whole 100 goes to wheat...
        expect(result.rows.find((r) => r.commodity === 'wheat')?.payrollCost).toBe(100);
        // ...and nothing is charged to the parcel's own Maize.
        expect(result.rows.find((r) => r.commodity === 'maize')?.payrollCost ?? 0).toBe(0);
        expect(allocatedCents(result)).toBe(10_000);
    });

    it('leaves a parcel whose cropType is not a commodity unattributable', async () => {
        // 'Grass' is in the picker and resolves to no commodity, correctly: a
        // ley is a land use, not something the market prices. Its share must
        // be REPORTED, never charged to a crop that does not exist and never
        // redistributed onto the cropped parcels — redistributing would make
        // idle land free and make the remaining crop look more expensive the
        // more land is left fallow.
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('p-maize', 10, 'Maize'),
            parcel('p-grass', 10, 'Grass'),
        ]);
        mockDb.planting.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['maize']));

        const result = await netWorthResult(ctx);

        expect(result.rows.find((r) => r.commodity === 'maize')?.payrollCost).toBe(50);
        expect(result.unallocatedToCrop.amount).toBe(50);
        expect(result.unallocatedToCrop.parcelIds).toEqual(['p-grass']);
        // Conservation across the new split: attributed + reported = amount.
        expect(allocatedCents(result)).toBe(10_000);
    });

    it('marks a cropType-derived share ALLOCATED, not exact', async () => {
        // The share came from an area weight, not a direct link, so the
        // calculator must keep reading it through the same uncertainty
        // vocabulary a pro-rata payroll share has always used.
        mockDb.parcel.findMany.mockResolvedValue([parcel('p-maize', 10, 'Maize')]);
        mockDb.planting.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'HOLDING' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['maize']));

        const result = await netWorthResult(ctx);

        expect(result.rows.find((r) => r.commodity === 'maize')?.payrollAllocated).toBe(true);
    });

    it('conserves over awkward amounts with a mixed holding', async () => {
        for (const amount of [100, 0.01, 999.99, 1_234.56, 7]) {
            resetMocks();
            mockDb.parcel.findMany.mockResolvedValue([
                parcel('p-planted', 1.7),
                parcel('p-crop-only', 2.3, 'Maize'),
                parcel('p-grass', 0.9, 'Grass'),
            ]);
            mockDb.planting.findMany.mockResolvedValue([
                planting({ id: 'plant-a', parcelId: 'p-planted', areaM2: 17_000 }),
            ]);
            mockDb.costEntry.findMany.mockResolvedValue([
                payroll({ amount, allocationBasis: 'HOLDING' }),
            ]);
            mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));

            const result = await netWorthResult(ctx);
            expect({ amount, cents: allocatedCents(result) }).toEqual({
                amount,
                cents: Math.round(amount * 100),
            });
        }
    });
});

/**
 * An UNLINKED TARGET cost on a farm with no plantings falls back to the
 * parcels' own crops.
 *
 * This is the arm the owner's farm actually takes, and #1541 did not reach it:
 * that change added the per-parcel `cropType` fallback inside the HOLDING /
 * PARCEL_SUBSET spread only, while all four of the farm's live cost entries
 * are TARGET with no link and it has no real plantings. So every one of them
 * stayed unattributable and every per-commodity payroll cost still read zero.
 *
 * The TARGET invariant is narrow and survives: a farm WITH plantings never
 * reaches this branch, so no existing row moves by a cent. Only the case that
 * previously produced NOTHING behaves differently.
 */
describe('TARGET basis — unlinked, no plantings, falls back to parcel crops', () => {
    it("attributes an unlinked cost to the parcels' crops when there are no plantings", async () => {
        // The owner's shape: TARGET, no plantingId, no seasonId, no plantings,
        // parcels carrying real cropTypes.
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('p-maize', 30, 'Maize'),
            parcel('p-wheat', 10, 'Wheat'),
        ]);
        mockDb.planting.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'TARGET' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['maize', 'wheat']));

        const result = await netWorthResult(ctx);

        // 100.00 over 40 ha, 3:1 by area.
        expect(result.rows.find((r) => r.commodity === 'maize')?.payrollCost).toBe(75);
        expect(result.rows.find((r) => r.commodity === 'wheat')?.payrollCost).toBe(25);
        expect(result.exclusions.payrollUnattributable).toEqual([]);
        expect(result.unallocatedToCrop.amount).toBe(0);
        expect(allocatedCents(result)).toBe(10_000);
    });

    it('does NOT parcel-attribute a SEASON-SCOPED row', async () => {
        // The guard that stops a fabrication. `Parcel.cropType` is the crop
        // standing there NOW and carries no year, so charging a season-scoped
        // cost to it would invent the association. `ParcelCropSeason` is the
        // right basis for that and is deliberately not used — see #1530.
        mockDb.parcel.findMany.mockResolvedValue([parcel('p-maize', 10, 'Maize')]);
        mockDb.planting.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([
            payroll({ allocationBasis: 'TARGET', seasonId: 's-past' }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['maize']));

        const result = await netWorthResult(ctx);

        expect(result.exclusions.payrollUnattributable.map((e) => e.id)).toEqual(['pay-1']);
        expect(result.rows.find((r) => r.commodity === 'maize')?.payrollCost ?? 0).toBe(0);
    });

    it('leaves the row unattributable when NO parcel resolves to a commodity', async () => {
        // The channel guard. Without the `.some(...)` check the fallback would
        // run, attribute nothing, and report the cost through
        // `unallocatedToCrop` instead — a different surface saying a different
        // thing about a case that is unchanged in substance.
        mockDb.parcel.findMany.mockResolvedValue([
            parcel('p-grass', 10, 'Grass'),
            parcel('p-bare', 10, null),
        ]);
        mockDb.planting.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'TARGET' })]);
        mockGetMarketReferences.mockResolvedValue(priced([]));

        const result = await netWorthResult(ctx);

        expect(result.exclusions.payrollUnattributable.map((e) => e.id)).toEqual(['pay-1']);
        expect(result.unallocatedToCrop.amount).toBe(0);
    });

    it('a farm WITH plantings is untouched — the TARGET invariant', async () => {
        // The assertion that makes this change safe. The parcel says Maize and
        // the planting says wheat; TARGET must still weight PLANTINGS, so the
        // whole cost goes to wheat and maize gets nothing. If the fallback ever
        // fired when plantings exist, an existing row would move.
        mockDb.parcel.findMany.mockResolvedValue([parcel('p-1', 10, 'Maize')]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'plant-1', parcelId: 'p-1', areaM2: 100_000 }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ allocationBasis: 'TARGET' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));

        const result = await netWorthResult(ctx);

        expect(result.rows.find((r) => r.commodity === 'wheat')?.payrollCost).toBe(100);
        expect(result.rows.find((r) => r.commodity === 'maize')?.payrollCost ?? 0).toBe(0);
    });

    it('conserves over awkward amounts on the fallback path', async () => {
        for (const amount of [100, 0.01, 999.99, 1_234.56, 7]) {
            resetMocks();
            mockDb.parcel.findMany.mockResolvedValue([
                parcel('p-a', 1.7, 'Maize'),
                parcel('p-b', 2.3, 'Wheat'),
                parcel('p-grass', 0.9, 'Grass'),
            ]);
            mockDb.planting.findMany.mockResolvedValue([]);
            mockDb.costEntry.findMany.mockResolvedValue([
                payroll({ amount, allocationBasis: 'TARGET' }),
            ]);
            mockGetMarketReferences.mockResolvedValue(priced(['maize', 'wheat']));

            const result = await netWorthResult(ctx);
            expect({ amount, cents: allocatedCents(result) }).toEqual({
                amount,
                cents: Math.round(amount * 100),
            });
        }
    });
});

/**
 * The usecase POPULATES `unattributedCostEntries` from its own exclusions.
 *
 * Every other test of this field asserts what the vocabulary DOES with it.
 * This is the only one that proves the usecase supplies it: hardcode it to 0
 * in `finalizeRow` and all of those keep passing, because their fixtures set
 * the value by hand. That is the seam a new reader creates (#1530).
 */
describe('unattributedCostEntries is wired from the usecase (#1530)', () => {
    /** A payroll row linked to a planting whose crop has no commodity. */
    const unattributableSetup = () => {
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-good', areaM2: 10_000 }),
            planting({
                id: 'p-bad',
                areaM2: 10_000,
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: null } },
            }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([
            payroll({ id: 'pay-1', plantingId: 'p-bad' }),
        ]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));
    };

    it('counts an entry that reached no commodity, and says so on the row', async () => {
        unattributableSetup();

        const result = await netWorthResult(ctx);

        // The exclusion is recorded...
        expect(result.exclusions.payrollUnattributable.map((e) => e.id)).toEqual(['pay-1']);
        // ...and it reaches the row, which is the wiring this test exists for.
        const wheat = result.rows.find((r) => r.commodity === 'wheat');
        expect(wheat?.unattributedCostEntries).toBe(1);
        // ...and the figures built from cost are qualified rather than exact.
        expect(wheat?.perArea.uncertainty).toBe('atMost');
    });

    it('rides EVERY row, because the cost is missing from every figure', async () => {
        // The count is farm-wide, not per-commodity: an unattributed cost is
        // absent from all of them, so splitting it between rows would imply we
        // knew which crop it belonged to — the thing we just failed to work out.
        mockDb.parcel.findMany.mockResolvedValue([]);
        mockDb.planting.findMany.mockResolvedValue([
            planting({ id: 'p-wheat', areaM2: 10_000 }),
            planting({
                id: 'p-maize',
                areaM2: 10_000,
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } },
            }),
            planting({
                id: 'p-bad',
                areaM2: 10_000,
                cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: null } },
            }),
        ]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ id: 'pay-1', plantingId: 'p-bad' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));

        const result = await netWorthResult(ctx);

        expect(result.rows.length).toBeGreaterThan(1);
        for (const r of result.rows) {
            expect({ commodity: r.commodity, n: r.unattributedCostEntries }).toEqual({
                commodity: r.commodity,
                n: 1,
            });
        }
    });

    it('is 0 when every cost was attributed — the control', async () => {
        // Without this, the two assertions above pass for a field hardcoded to
        // a non-zero constant.
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-good', areaM2: 10_000 })]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ id: 'pay-1', plantingId: 'p-good' })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.exclusions.payrollUnattributable).toEqual([]);
        expect(result.rows.find((r) => r.commodity === 'wheat')?.unattributedCostEntries).toBe(0);
    });
});

/**
 * The usecase's own `cashCostTotal` equals the sum of its printed slices
 * (#556, the usecase half).
 *
 * `tests/unit/grain/calculator-payload.test.ts` asserts the same identity, but
 * against a fixture whose `cashCostTotal` is set by hand — so it cannot catch
 * the mistake that matters: the USECASE adding a fourth term to the total and
 * nobody adding its slice. Here both sides are computed from the same scenario.
 *
 * This is the guard #1530's slice 3 needs before a fourth term exists, not
 * after.
 */
describe('cashCostTotal equals the sum of its printed slices (#556)', () => {
    const sliceSum = (r: Parameters<typeof toCalculatorRow>[0]) =>
        Math.round(
            toCalculatorRow(r).costBreakdown.reduce((s, x) => s + x.value, 0) * 100,
        ) / 100;

    it('holds on a farm with all three cost terms live', async () => {
        mockDb.planting.findMany.mockResolvedValue([planting({ id: 'p-1', areaM2: 30_000 })]);
        mockDb.parcelLease.findMany.mockResolvedValue([]);
        mockDb.costEntry.findMany.mockResolvedValue([payroll({ amount: 275.55 })]);
        mockGetMarketReferences.mockResolvedValue(priced(['wheat']));

        const result = await netWorthResult(ctx);

        expect(result.rows.length).toBeGreaterThan(0);
        for (const r of result.rows) {
            expect({ commodity: r.commodity, sum: sliceSum(r) }).toEqual({
                commodity: r.commodity,
                sum: r.cashCostTotal,
            });
        }
    });

    it('holds over awkward payroll amounts, where the odd cent lands', async () => {
        for (const amount of [0.01, 7, 100, 999.99, 1_234.56]) {
            resetMocks();
            mockDb.planting.findMany.mockResolvedValue([
                planting({ id: 'p-1', areaM2: 17_000 }),
                planting({
                    id: 'p-2',
                    areaM2: 23_000,
                    cropPlan: { seasonId: 's-1', cropType: { commodityCanonical: 'maize' } },
                }),
            ]);
            mockDb.costEntry.findMany.mockResolvedValue([payroll({ amount })]);
            mockGetMarketReferences.mockResolvedValue(priced(['wheat', 'maize']));

            const result = await netWorthResult(ctx);
            for (const r of result.rows) {
                expect({ amount, commodity: r.commodity, sum: sliceSum(r) }).toEqual({
                    amount,
                    commodity: r.commodity,
                    sum: r.cashCostTotal,
                });
            }
        }
    });
});

describe('expected subsidies are income (#4088; owner, 2026-12-29)', () => {
    const price = (currency: string) => mockGetMarketReferences.mockResolvedValue(
        new Map(['wheat', 'maize'].map((c) => [c, { pricePerTonne: 200, currency, observedAt: '2026-12-02', source: 'X' }])));
    beforeEach(() => {
        price('EUR');
        mockDb.parcel.findMany.mockResolvedValue([
            { id: 'pa-1', areaHa: 32.478, cropType: 'Wheat', isSampleData: false },
            { id: 'pa-2', areaHa: 69.098, cropType: 'Maize', isSampleData: false },
        ]);
    });
    const expect2 = (n: number) => Math.round(n * 100) / 100;

    it('with no yield entered they are the crop’s whole net worth and income per decare', async () => {
        const result = await netWorthResult(ctx);
        const wheat = result.rows.find((r) => r.commodity === 'wheat')!;
        const support = result.support.crops.find((c) => c.commodity === 'wheat')!.amount;
        expect(support).toBeGreaterThan(1_000);
        expect(wheat).toMatchObject({ supportValue: support, netWorth: support, standingCropValue: 0 });
        expect(wheat.perArea).toMatchObject({ incomePerDca: expect2(support / 324.78), marginPerDca: null });
        // Every crop's, once: the total is the farm's own subsidies.
        expect(result.farm.totals).toEqual([expect.objectContaining({ netWorth: result.support.amount, supportValue: result.support.amount })]);
    });

    it('beside a harvest they are added to it, and to the margin', async () => {
        mockDb.cropYieldForecast.findMany.mockResolvedValue([{ commodityCanonical: 'wheat', yieldKgPerHa: 5_500 }]);
        const wheat = (await netWorthResult(ctx)).rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat.standingCropValue).toBe(35_725.8);
        expect(wheat.netWorth).toBe(expect2(35_725.8 + wheat.supportValue));
        expect(wheat.perArea).toMatchObject({ standingValuePerDca: 110, incomePerDca: expect2(110 + wheat.supportValue / 324.78), marginPerDca: expect2(110 + wheat.supportValue / 324.78) });
    });

    it('beside a price that is not in euro they are not added', async () => {
        price('USD');
        const wheat = (await netWorthResult(ctx)).rows.find((r) => r.commodity === 'wheat')!;
        expect(wheat).toMatchObject({ supportValue: 0, netWorth: 0 });
    });
});
