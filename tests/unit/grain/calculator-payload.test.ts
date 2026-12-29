/**
 * `buildCalculatorPayload` — the ONE mapper behind both the calculator page
 * and `GET /api/t/:slug/grain/calculator`.
 *
 * It was extracted from `grain/calculator/page.tsx` when the native client
 * needed the same answer over HTTP. The point of the extraction is that the
 * two consumers cannot describe the calculator differently, so the property
 * worth pinning is not "the numbers are right" — the usecase owns those — but
 * that what crosses the wire is EXACTLY what crosses the RSC boundary.
 *
 * Hence the round-trip test: a Date or a Decimal reaching this payload would
 * serialise for the page (React handles it) and mutate or throw for the route.
 * That is a divergence no type checks, because both sides share the type.
 */
import { buildCalculatorPayload, toCalculatorRow } from '@/lib/grain/calculator-payload';
import { CalculatorDataSchema } from '@/lib/dto/grain-calculator.dto';
import { UNKNOWN_RENT_CURRENCY } from '@/lib/grain/cost-metrics';
import { farmSupport } from '@/lib/agro/benchmarks/farm-support';
import type {
    CommodityNetWorthRow,
    GrainNetWorthResult,
} from '@/app-layer/usecases/grain-net-worth';

/**
 * The base row is annotated BEFORE the override spread, and that is load-bearing.
 *
 * `return { ...literals, ...over }` with `over: Partial<T>` types every shared
 * key from the PARTIAL, so a wrong literal default is masked — the property is
 * already `T[K]` by the time the return is checked. Measured here: this fixture
 * carried `uncertainty: 'EXACT'` for its whole life. The real vocabulary is
 * `UNCERTAINTY.EXACT === 'exact'`, the type is a union of the six lowercase
 * values, and `'EXACT'` is in none of them. tsc never said a word.
 *
 * There was a SECOND suppression stacked on it — the return carried
 * `as CommodityNetWorthRow`, which silences the same class of error on its own.
 * Either one alone would have hidden the wrong value; both together meant no
 * amount of typechecking could ever have found it.
 *
 * Naming the base with its type restores the check: the literals are validated
 * on their own, then overridden.
 */
function row(over: Partial<CommodityNetWorthRow> = {}): CommodityNetWorthRow {
    const base: CommodityNetWorthRow = {
        commodity: 'wheat',
        pricePerTonne: 420,
        priceCurrency: 'BGN',
        // A bare DAY, which is what `trends.ts` emits
        // (`latest.date.toISOString().slice(0, 10)`). The fixture carried a
        // full instant here until the schema declared the format — the third
        // value in this builder that had drifted from the real producer and
        // could not be seen, because a `string` field accepts any string.
        priceObservedAt: '2026-09-01',
        priceSource: 'market',
        standingCropAreaHa: 12,
        // #1512: land the crop OCCUPIES — the cost rate's denominator.
        occupiedAreaHa: 12,
        standingCropExpectedKg: 60_000,
        farmYieldKgPerDca: 500,
        standingCropPlantingIds: ['p1'],
        standingCropValue: 25_200,
        perArea: {
            areaDca: 120,
            costAreaDca: 120,
            costCurrency: null,
            costRefusalCode: null,
            marginRefusalCode: null,
            standingValuePerDca: 210,
            incomePerDca: 210,
            attributableCostPerDca: 90,
            marginPerDca: 120,
            uncertainty: 'exact',
            refusalCode: null,
        },
        breakEven: {
            breakEvenPricePerTonne: 180,
            marketPricePerTonne: 420,
            currency: 'BGN',
            coverPercent: 233,
            covered: true,
            uncertainty: 'exact',
            refusalCode: null,
        },
        grainOnHandTonnes: 4,
        grainOnHandLotIds: ['l1'],
        grainOnHandValue: 1_680,
        supportValue: 0,
        attributedCropCost: 800,
        stockUseByCategory: [],
        attributedCropCostCurrencies: ['BGN'],
        attributedCropCostCurrencyMixed: false,
    // #1530's fourth cashCostTotal slice. Zero here: this fixture is about the
    // payload shape, and a farm with no typed per-crop cost is the common case.
    typedCropCost: 0,
    typedCropCostCurrencies: [],
        rentCostMoneyAmount: 300,
        rentCostProduceKg: 0,
        rentCostProduceValue: null,
        payrollCost: 150,
        payrollCostCurrencies: ['BGN'],
        payrollCostCurrencyMixed: false,
        payrollAllocated: true,
        cashCostTotal: 1_250,
        cashCostCurrencies: ['BGN'],
        cashCostCurrencyMixed: false,
        imputedLandCharge: null,
        imputedLandChargeAreaHa: 0,
        imputedLandChargePerHa: null,
        imputedLandChargeRefusalCode: null,

        // The whole net-worth block was ABSENT until the cast came off, so
        // every test here ran against a row whose `netWorth` was undefined —
        // which the vocabulary reads as null and reports as REFUSED. The
        // fixture was exercising the refusal path while reading as the happy
        // one. Values follow the row's own terms:
        //   netAssetPosition = standingCropValue + grainOnHandValue - rentCostProduceValue
        //   netWorth         = netAssetPosition - cashCostTotal
        unvaluedNoUnitCost: 0,
        unattributedCostEntries: 0,
        unvaluedUnitMismatch: 0,
        netAssetPosition: 26_880,
        netWorth: 25_630,
        netWorthUnavailableReason: null,
        netWorthUnavailableCode: null,
        netWorthUnavailableParams: null,
    };
    return { ...base, ...over };
}

function result(rows: CommodityNetWorthRow[]): GrainNetWorthResult {
    return {
        generatedAt: '2026-09-21T10:00:00.000Z',
        seasonId: 's1',
        harvestYear: 2027,
        rows,
        farm: { totals: [], perArea: { areaDca: 0, byCurrency: [] }, refusedWithoutCurrency: [] },
        exclusions: {
            plantingsMissingYieldEstimate: [],
            plantingsUnknownCommodity: [],
            lotsUnresolvedUnit: [],
            lotsUnknownCommodity: [],
            commoditiesWithNoPrice: [],
            leasesUnresolvedRent: [],
            leasesUnattributed: [],
            leasesProduceRentUnpriced: [],
            payrollUnattributable: [],
    typedCostNoCommodity: [],
    consumptionSupersededByTyped: [],
        },
        unvalued: { noUnitCost: 0, unitMismatch: 0 },
        cashOut: [],
        stockUse: {
            total: 60,
            currency: 'EUR',
            byCategory: [{ category: 'FERTILIZER', amount: 60 }],
            byCrop: [{ commodity: 'wheat', amount: 40 }, { commodity: null, amount: 15 }],
            unpriced: {
                count: 1,
                products: ['Product'],
                lots: [{ lotId: 'lot-1', lotCode: 'L-1', productName: 'Product' }],
            },
            withoutParcel: 5,
            replacedByTyped: [{ commodity: 'wheat', category: 'FERTILIZER', amount: 40 }],
            otherCurrencies: [],
            capped: false,
        },
        unallocatedToCrop: { amount: 0, areaHa: 0, parcelIds: [], currencies: [] },
        imputedLandCharge: { perHa: null, areaHa: 0, totalAmount: null, refusalCode: null },
        support: farmSupport(rows.map((r) => ({ commodity: r.commodity, parcelsHa: [r.occupiedAreaHa] })), 40),
        truncated: false,
    } satisfies GrainNetWorthResult;
}

/**
 * Every leaf, so a non-primitive cannot hide inside a nested object.
 *
 * Only PLAIN objects and arrays are walked into. Anything else — a Date, a
 * Decimal, any class instance — is a leaf, and therefore visible as an
 * offender below.
 *
 * That distinction is the whole test. The first version recursed on anything
 * `typeof 'object'`, and `Object.entries(new Date())` is `[]` — so a Date
 * produced ZERO leaves and the check written to catch a Date could not see
 * one. A mutation that planted a Date in the payload left this test GREEN;
 * only the round-trip test caught it. A walker that skips what it is hunting
 * certifies nothing.
 */
function leaves(value: unknown, path = '$'): Array<[string, unknown]> {
    if (value === null || typeof value !== 'object') return [[path, value]];
    if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, `${path}[${i}]`));
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return [[path, value]];
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
        leaves(v, `${path}.${k}`),
    );
}

describe('buildCalculatorPayload', () => {
    it('survives a JSON round-trip unchanged — the page and the route serve one payload', () => {
        const payload = buildCalculatorPayload(result([row()]));
        expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);
    });

    it('carries no Date, Decimal or other non-primitive leaf', () => {
        const payload = buildCalculatorPayload(result([row()]));
        const offenders = leaves(payload).filter(
            ([, v]) => v !== null && typeof v === 'object',
        );
        // Named, not counted — a failure should say WHICH field broke the
        // guarantee rather than that some field did.
        expect(offenders.map(([p]) => p)).toEqual([]);
    });

    it('filters the internal rent sentinel out of the currency list, and says so separately', () => {
        const withSentinel = toCalculatorRow(
            row({ cashCostCurrencies: ['BGN', UNKNOWN_RENT_CURRENCY] }),
        );
        expect(withSentinel.costCurrencyCodes).toEqual(['BGN']);
        expect(withSentinel.rentCurrencyUnknown).toBe(true);

        const clean = toCalculatorRow(row({ cashCostCurrencies: ['BGN'] }));
        expect(clean.costCurrencyCodes).toEqual(['BGN']);
        expect(clean.rentCurrencyUnknown).toBe(false);
    });

    it('states the rent-in-grain term only when the farm has one', () => {
        // A rent line reading "− 0 kg" states a term the farm does not have.
        expect(toCalculatorRow(row({ rentCostProduceKg: 0 })).showProduceRent).toBe(false);
        expect(toCalculatorRow(row({ rentCostProduceKg: 500 })).showProduceRent).toBe(true);
    });

    it('decides the cost composition server-side — three slices, in order', () => {
        const slices = toCalculatorRow(row()).costBreakdown;
        expect(slices.map((s) => s.id)).toEqual(['field', 'rent', 'payroll']);
        expect(slices.map((s) => s.value)).toEqual([800, 300, 150]);
    });

    it('sends the used stock beside the slices, not as one of them', () => {
        const used = [{ category: 'SEED' as const, amount: 30 }];
        const r = toCalculatorRow(row({ stockUseByCategory: used }));
        // The `field` slice already holds this money, so a slice of its own
        // would make the slices exceed the printed total.
        expect(r.stockUseByCategory).toEqual(used);
        expect(r.costBreakdown).toEqual(toCalculatorRow(row()).costBreakdown);
    });

    it('keeps every top-level key the consumers read', () => {
        const payload = buildCalculatorPayload(result([row()]));
        expect(Object.keys(payload).sort()).toEqual(
            [
                'cashOut',
                'exclusions',
                'farm',
                'generatedAt',
                'harvestYear',
                'imputedLandCharge',
            'support',
                'rows',
                'seasonId',
                'stockUse',
                'truncated',
                'unallocatedToCrop',
                'unvalued',
            ].sort(),
        );
    });
});

/**
 * The payload against its PUBLISHED schema.
 *
 * The docblock at the top of this file names the gap precisely: a divergence
 * between the two consumers is one "no type checks, because both sides share
 * the type". That is now also true of the schema — `CalculatorData` is
 * `z.infer` of `CalculatorDataSchema`, so the compiler already forbids the
 * mapper returning a different SHAPE.
 *
 * What the compiler still cannot see is VALUES, and that is what this covers: a
 * Date or a Decimal satisfies `z.infer`'s `string`/`number` at compile time
 * only because the mapper claims it does. Parsing the real output is what would
 * catch one arriving, and parsing it AFTER a JSON round-trip is what the route
 * actually hands a client.
 */
describe('the payload conforms to the schema the API publishes', () => {
    const overTheWire = (v: unknown) => JSON.parse(JSON.stringify(v));

    it('parses a real payload, strictly, after a JSON round trip', () => {
        const payload = buildCalculatorPayload(result([row()]));
        const parsed = CalculatorDataSchema.strict().safeParse(overTheWire(payload));
        if (!parsed.success) {
            throw new Error(`payload rejected:\n${JSON.stringify(parsed.error.issues, null, 2)}`);
        }
    });

    it('parses a payload with NOTHING to report — the empty farm', () => {
        // The shape a brand-new tenant receives. Every array empty is a valid
        // answer, not a missing one, and a schema that only ever saw a
        // populated fixture would not say so.
        const parsed = CalculatorDataSchema.strict().safeParse(overTheWire(buildCalculatorPayload(result([]))));
        if (!parsed.success) {
            throw new Error(`empty payload rejected:\n${JSON.stringify(parsed.error.issues, null, 2)}`);
        }
    });

    it('parses a refused row — the state the calculator exists to express', () => {
        // A row whose net worth cannot be computed still has to serialise:
        // the refusal, its code and its params are the payload's substance,
        // not an error path.
        const refused = row({ pricePerTonne: null, priceCurrency: null });
        const parsed = CalculatorDataSchema.strict().safeParse(
            overTheWire(buildCalculatorPayload(result([refused]))),
        );
        if (!parsed.success) {
            throw new Error(`refused row rejected:\n${JSON.stringify(parsed.error.issues, null, 2)}`);
        }
    });

    it('rejects a Date or a Decimal reaching the payload', () => {
        // The failure this whole module exists to prevent, asserted from the
        // schema's side. A Date survives the page (React renders it) and
        // becomes a string for the route — two consumers, one type, different
        // answers. Here it fails loudly.
        const payload = buildCalculatorPayload(result([row()]));
        const poisoned = { ...payload, generatedAt: new Date() as unknown as string };
        expect(CalculatorDataSchema.safeParse(poisoned).success).toBe(false);
    });
});

/**
 * The printed slices must sum to the printed total (#556).
 *
 * #556 was a figure whose parts did not add up to the number beside them, and
 * the `IMPUTED_LAND_CHARGE` docblock keeps that term OUT of `cashCostTotal`
 * for exactly this reason: "a fourth term would leave the printed slices short
 * of the printed total".
 *
 * That constraint was never asserted. The closest test pinned
 * `[800, 300, 150]` against a fixture whose `cashCostTotal` is `1_250` — the
 * identity held by coincidence of the numbers chosen, so a fourth term added
 * to the total and forgotten in the breakdown left it green.
 *
 * This is the PAYLOAD half: the breakdown mirrors the total it is shown
 * beside. The usecase half — that the usecase's own `cashCostTotal` equals the
 * sum of the slices built from its own row — is in
 * `tests/unit/grain-net-worth.test.ts`, because only there is the total
 * COMPUTED rather than supplied by a fixture.
 */
describe('the cost slices sum to cashCostTotal', () => {
    /** Summed the way the UI adds them: over the values it renders. */
    const sliceSum = (r: ReturnType<typeof toCalculatorRow>) =>
        Math.round(r.costBreakdown.reduce((s, x) => s + x.value, 0) * 100) / 100;

    it('holds on the default fixture', () => {
        const r = toCalculatorRow(row());
        expect(sliceSum(r)).toBe(r.cashCostTotal);
    });

    it('holds across varied compositions, so it is not one fixture’s coincidence', () => {
        const cases = [
            { attributedCropCost: 0, rentCostMoneyAmount: 0, payrollCost: 0, cashCostTotal: 0 },
            { attributedCropCost: 1_234.56, rentCostMoneyAmount: 0, payrollCost: 0.01, cashCostTotal: 1_234.57 },
            { attributedCropCost: 0, rentCostMoneyAmount: 999.99, payrollCost: 0, cashCostTotal: 999.99 },
            { attributedCropCost: 10, rentCostMoneyAmount: 20, payrollCost: 30, cashCostTotal: 60 },
        ];

        for (const c of cases) {
            const r = toCalculatorRow(row(c));
            expect({ ...c, sum: sliceSum(r) }).toEqual({ ...c, sum: c.cashCostTotal });
        }
    });

    it('does NOT hold when a term joins the total without joining the breakdown', () => {
        // #556 simulated directly rather than hoped against: this is what a
        // fourth `cashCostTotal` term looks like before its slice is added. If
        // the assertions above can pass for such a row, they are decoration.
        const r = toCalculatorRow(row({ cashCostTotal: 1_250 + 400 }));
        expect(sliceSum(r)).not.toBe(r.cashCostTotal);
    });
});
