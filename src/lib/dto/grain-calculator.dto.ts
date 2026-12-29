/**
 * The grain calculator's wire payload, as schemas — and the mechanism that
 * stops them being a second spelling of it.
 *
 * ── the objection this file had to answer ──
 *
 * `grain.paths.ts` left this one operation's response as `z.unknown()`, with a
 * reason that was correct: `CalculatorData` is deep, and hand-writing it as Zod
 * would make a THIRD spelling of one money payload — beside the TypeScript
 * interfaces and the mapper that builds it — free to drift from both, with
 * nothing to make the copies disagree out loud.
 *
 * Writing the copy anyway would have been the wrong answer. So the payload gets
 * a single source of truth instead, in two parts:
 *
 * **1. For the payload's OWN types, the schema IS the type.** `CalculatorData`,
 * `CalculatorRow`, `CalculatorCostSlice`, `CalculatorExclusions` and
 * `CalculatorCashOutLine` are now `z.infer` of the schemas below, exported from
 * `calculator-payload.ts` under their original names. There is no second
 * spelling to drift because there is no second definition — one edit changes
 * the type, the validator and the published contract together.
 *
 * **2. For types other modules OWN, the mirror is PINNED at compile time.**
 * `PerAreaFigures`, `BreakEvenFigures`, `FarmNetWorthTotal`, `ExclusionEntry`,
 * `UncertaintyState` and `GrainImputedLandCharge` are computed by modules that
 * should not have to care that a wire exists, so those stay TypeScript-first
 * and are mirrored here. Each mirror carries an `Equals<>` assertion against
 * the real type: if the two ever diverge by one field or one union member, it
 * is a TYPE ERROR, not a silent lie in the spec.
 *
 * That is precisely the "nothing would make the copy disagree out loud" the
 * original note worried about — so the note's condition is met rather than
 * overridden. Where a const already exists (`UNCERTAINTY`,
 * `IMPUTED_LAND_CHARGE_REFUSAL_CODES`) the enum is DERIVED from it and not even
 * mirrored.
 *
 * ── one thing this corrected ──
 *
 * `CalculatorCostSlice.variant` was typed `StatusBreakdownVariant | undefined`
 * — a REQUIRED key holding undefined. `undefined` does not survive
 * `JSON.stringify`, so on the wire that key is simply ABSENT. The schema says
 * optional, which is what a client actually receives.
 */
import { z } from '@/lib/openapi/zod';
import { UNCERTAINTY, IMPUTED_LAND_CHARGE_REFUSAL_CODES } from '@/lib/grain/uncertainty';
import { CANONICAL_COMMODITIES } from '@/lib/market/commodity-vocabulary';
import type { UncertaintyState, ImputedLandChargeRefusalCode } from '@/lib/grain/uncertainty';
import type {
    PerAreaCostRefusalCode,
    PerAreaFigures,
    PerAreaRefusalCode,
} from '@/lib/grain/per-area';
import type { BreakEvenFigures, BreakEvenRefusalCode } from '@/lib/grain/break-even';
import type { FarmNetWorthTotal } from '@/lib/grain/farm-total';
import type {
    FarmPerAreaCurrencyTotal,
    FarmPerAreaFigures,
    FarmPerAreaOmissions,
} from '@/lib/grain/farm-per-area';
import type { ExclusionEntry } from '@/lib/grain/exclusion-labels';
import type { CategoryAmount, StockUseSummary } from '@/lib/grain/stock-use';
import { CostCategorySchema } from '@/app-layer/schemas/grain.schemas';
import type { GrainImputedLandCharge } from '@/app-layer/usecases/grain-net-worth';
// TYPE-only, so no component module is pulled into a server bundle.
import type { StatusBreakdownVariant } from '@/components/ui/status-breakdown';

/**
 * Exact type equality — not mutual assignability.
 *
 * The two differ in the case that matters: `{a: string}` is assignable to
 * `{a: string | undefined}` in one direction, so an `extends` pair would accept
 * a mirror that had quietly widened a field. This version compares the types
 * themselves, so an added member, a dropped one, or an optional that should be
 * required all fail.
 */
type Equals<X, Y> =
    (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;

/** Fails to compile unless the mirror and the owned type are identical. */
function assertMirrors<_T extends true>(): void {}

// ─── Leaf mirrors, each pinned to the module that owns it ───

/** DERIVED from the const — not a mirror, so nothing to pin. */
const UncertaintyStateSchema = z.nativeEnum(UNCERTAINTY);
assertMirrors<Equals<z.infer<typeof UncertaintyStateSchema>, UncertaintyState>>();

const ImputedLandChargeRefusalCodeSchema = z.enum(IMPUTED_LAND_CHARGE_REFUSAL_CODES);
assertMirrors<Equals<z.infer<typeof ImputedLandChargeRefusalCodeSchema>, ImputedLandChargeRefusalCode>>();

/** No const array exists for these two, so they are spelled and pinned. */
const PerAreaRefusalCodeSchema = z.enum(['NO_STANDING_CROP_AREA', 'NO_STANDING_CROP_VALUE']);
assertMirrors<Equals<z.infer<typeof PerAreaRefusalCodeSchema>, PerAreaRefusalCode>>();

// Mirrored the same way, and SEPARATE on purpose: the cost rate's refusals are a
// different vocabulary from the value figures' (#1512). `assertMirrors` is what
// makes adding a code to either one a compile error here rather than a silently
// unpublished enum member.
const PerAreaCostRefusalCodeSchema = z.enum([
    'NO_OCCUPIED_AREA',
    'COST_CURRENCY_MIXED',
    'COST_CURRENCY_UNRECORDED',
]);
assertMirrors<Equals<z.infer<typeof PerAreaCostRefusalCodeSchema>, PerAreaCostRefusalCode>>();

const BreakEvenRefusalCodeSchema = z.enum(['NO_EXPECTED_TONNAGE', 'NO_MARKET_PRICE']);
assertMirrors<Equals<z.infer<typeof BreakEvenRefusalCodeSchema>, BreakEvenRefusalCode>>();

const StatusBreakdownVariantSchema = z.enum([
    'brand',
    'success',
    'warning',
    'error',
    'info',
    'neutral',
]);
assertMirrors<Equals<z.infer<typeof StatusBreakdownVariantSchema>, StatusBreakdownVariant>>();

const INCOME =
    'Expected income of one decare: the harvest and the subsidies. With no expected yield it is the subsidies alone, and the refusal says what is missing. Show this one as the income; `standingValuePerDca` is the harvest alone.';

export const PerAreaFiguresSchema = z
    .object({
        /** Display unit. Storage stays hectares; there is no second stored unit. */
        areaDca: z.number(),
        costAreaDca: z.number().openapi({
            description:
                'Decares that `attributableCostPerDca` was divided by — the land the crop OCCUPIES. DIFFERENT from `areaDca`, which is the yield-covered area and is the denominator of the value and margin figures only. Display this one beside the cost rate: showing `areaDca` there contradicts it, and on a farm with no yield estimates `areaDca` is 0 while the cost rate is real.',
        }),
        standingValuePerDca: z.number().nullable(),
        incomePerDca: z.number().nullable().openapi({ description: INCOME }),
        attributableCostPerDca: z.number().nullable(),
        /**
         * `(standingCropValue − attributableCost) / area`. A MARGIN, never
         * "net worth per dca" — it is built from a strict SUBSET of net
         * worth's terms (the ones sharing an area), and the two must not be
         * mistaken for each other.
         */
        marginPerDca: z.number().nullable(),
        marginRefusalCode: z
            .union([
                PerAreaRefusalCodeSchema,
                PerAreaCostRefusalCodeSchema,
                // The one margin-only reason: a single cost currency that is
                // not the price currency. The cost RATE survives it (#1606),
                // so it belongs to neither of the other two vocabularies.
                z.literal('COST_PRICE_CURRENCY_MISMATCH'),
            ])
            .nullable()
            .openapi({
                description:
                    'Why `marginPerDca` is null. Non-null exactly when it is null. A UNION of the value and cost vocabularies rather than a list of its own, because a margin needs both sides and is refused for either side’s reason — so there is nothing new to translate. Added in #2259, which fixed a margin that was computed whenever the VALUE figures were, ignoring the cost refusal: a crop with costs in two currencies had `attributableCostPerDca: null` with `COST_CURRENCY_MIXED` and a `marginPerDca` built from that same un-addable sum, reported as `exact`.',
            }),
        costCurrency: z
            .string()
            .nullable()
            .openapi({
                description:
                    'The currency `attributableCostPerDca` is in. `null` means NO cost row recorded one — render it in the tenant\u2019s display currency, which is what the product already does wherever it prints a cost. Null is an INSTRUCTION, not an absence: a cost that is not in one known currency is withheld rather than labelled, so this is never null beside a non-null rate for any other reason. Do NOT fall back to the market price currency — `attributableCostPerDca` and the market price need not share one, and that is the whole reason this field exists.',
            }),
        costRefusalCode: PerAreaCostRefusalCodeSchema.nullable().openapi({
            description:
                'Why `attributableCostPerDca` is null. Non-null exactly when it is null. A SEPARATE vocabulary from `refusalCode`, which describes the value figures: after #1512 the cost rate can be present when they are refused and refused when they are present.',
        }),
        uncertainty: UncertaintyStateSchema,
        refusalCode: PerAreaRefusalCodeSchema.nullable(),
    })
    .openapi('CalculatorPerAreaFigures', {
        description:
            'Per-decare figures over the terms that share a standing-crop area. marginPerDca is a margin over a subset of net worth’s terms, not net worth per decare. It needs BOTH sides: when `costRefusalCode` is set the cost cannot be subtracted, so the margin is withheld too and `marginRefusalCode` says which side failed (#2259).',
    });
assertMirrors<Equals<z.infer<typeof PerAreaFiguresSchema>, PerAreaFigures>>();

export const BreakEvenFiguresSchema = z
    .object({
        /** Cost ÷ tonnes — the price that clears. */
        breakEvenPricePerTonne: z.number().nullable(),
        marketPricePerTonne: z.number().nullable(),
        currency: z.string().nullable(),
        /** `market / breakEven × 100`. Dimensionless. */
        coverPercent: z.number().nullable(),
        /** Whether the market price clears the cost. Null when unknowable. */
        covered: z.boolean().nullable(),
        uncertainty: UncertaintyStateSchema,
        refusalCode: BreakEvenRefusalCodeSchema.nullable(),
    })
    .openapi('CalculatorBreakEvenFigures', {
        description:
            'Market price against the price that clears cost. covered is null when the comparison cannot be made at all, which is a different claim from false.',
    });
assertMirrors<Equals<z.infer<typeof BreakEvenFiguresSchema>, BreakEvenFigures>>();

export const FarmNetWorthTotalSchema = z
    .object({
        currency: z.string(),
        standingCropValue: z.number(),
        grainOnHandValue: z.number(),
        supportValue: z.number().openapi({ description: 'Of `netWorth`, what is expected subsidies: an estimate, not paid yet.' }),
        rentCostProduceValue: z.number(),
        cashCostTotal: z.number(),
        netWorth: z.number(),
        /** Commodities in this currency whose net worth was REFUSED. */
        refusedCommodities: z.array(z.string()),
        /** Composed from the contributing rows — never invented at this level. */
        uncertainty: UncertaintyStateSchema,
    })
    .openapi('CalculatorFarmTotal', {
        description:
            'One currency’s farm-level total. refusedCommodities names what is missing from it, so a total is never quietly short.',
    });
assertMirrors<Equals<z.infer<typeof FarmNetWorthTotalSchema>, FarmNetWorthTotal>>();

export const FarmPerAreaOmissionsSchema = z
    .object({
        standingValuePerDca: z.array(z.string()),
        attributableCostPerDca: z.array(z.string()),
        marginPerDca: z.array(z.string()),
    })
    .openapi('CalculatorFarmPerAreaOmissions', {
        description:
            'Which commodities each farm rate leaves out, sorted. Compare two lists to say «Без: …» once rather than per figure: when they are equal, one sentence covers the whole block.',
    });
assertMirrors<Equals<z.infer<typeof FarmPerAreaOmissionsSchema>, FarmPerAreaOmissions>>();

export const FarmPerAreaCurrencyTotalSchema = z
    .object({
        /** `null` = the tenant's display currency, as on `PerAreaFigures.costCurrency`. */
        currency: z.string().nullable(),
        areaDca: z.number(),
        costAreaDca: z.number(),
        standingValuePerDca: z.number().nullable(),
        incomePerDca: z.number().nullable().openapi({ description: INCOME }),
        attributableCostPerDca: z.number().nullable(),
        marginPerDca: z.number().nullable(),
        without: FarmPerAreaOmissionsSchema,
        /** Qualifies `marginPerDca`, composed from the rows that contributed. */
        uncertainty: UncertaintyStateSchema,
    })
    .openapi('CalculatorFarmPerArea', {
        description:
            'One currency’s farm-level per-decare rates. TWO denominators, and each figure divides by its own: areaDca is the yield-covered area behind standingValuePerDca and marginPerDca, costAreaDca is the occupied land behind attributableCostPerDca. Display each rate beside ITS denominator — showing the other contradicts it, exactly as on a row (#1512). Value and margin are in `currency` because they follow the row’s price currency; the cost rate is in it because it follows perArea.costCurrency, a DIFFERENT field, so one row can contribute its value here and its cost to another entry. A null currency means the tenant’s display currency, not an absence. marginPerDca excludes any row whose cost rate was refused, so it never blends currencies; `without.marginPerDca` names those.',
    });
assertMirrors<Equals<z.infer<typeof FarmPerAreaCurrencyTotalSchema>, FarmPerAreaCurrencyTotal>>();

export const FarmPerAreaFiguresSchema = z
    .object({
        /** Σ land over EVERY row — the farm’s size. NOT a rate’s denominator. */
        areaDca: z.number(),
        byCurrency: z.array(FarmPerAreaCurrencyTotalSchema),
    })
    .openapi('CalculatorFarmPerAreaFigures', {
        description:
            'The farm’s per-decare answer. `areaDca` is the farm’s LAND — every row’s occupied area, including crops whose rates were all refused — and is currency-independent, so it is deliberately NOT the denominator of anything in byCurrency. Read a rate’s denominator from its own entry.',
    });
assertMirrors<Equals<z.infer<typeof FarmPerAreaFiguresSchema>, FarmPerAreaFigures>>();

export const ExclusionEntrySchema = z
    .object({
        /** The record's id — the calculator's deep links need it. */
        id: z.string(),
        /** Human label. Falls back to the id when nothing resolves. */
        label: z.string(),
    })
    .openapi('CalculatorExclusionEntry', {
        description: 'One excluded record, carrying the id a deep link needs and a resolved label.',
    });
assertMirrors<Equals<z.infer<typeof ExclusionEntrySchema>, ExclusionEntry>>();

export const ImputedLandChargeSchema = z
    .object({
        /** Area-weighted mean of the tenant's own resolved money-lease rates. */
        perHa: z.number().nullable(),
        areaHa: z.number(),
        totalAmount: z.number().nullable(),
        refusalCode: ImputedLandChargeRefusalCodeSchema.nullable(),
    })
    .openapi('CalculatorImputedLandCharge', {
        description:
            'A rent charge imputed for OWNED land, refused with a reason rather than zeroed when the farm has no money lease to observe a rate from.',
    });
assertMirrors<Equals<z.infer<typeof ImputedLandChargeSchema>, GrainImputedLandCharge>>();

// ─── The payload's own shapes — these schemas ARE the types ───

export const CalculatorCostSliceSchema = z
    .object({
        id: z.string(),
        /** i18n key under `grain.calculator` — the consumer resolves it. */
        labelKey: z.string(),
        value: z.number(),
        /**
         * A PRESENTATION hint: which tone a table paints the slice. It travels
         * in the payload because the composition — which categories, in what
         * order, in which tone — is structure rather than data. A non-web
         * client may ignore it. Optional on the wire because `undefined` does
         * not survive JSON.
         */
        variant: StatusBreakdownVariantSchema.optional(),
    })
    .openapi('CalculatorCostSlice', {
        description:
            'One labelled slice of the cost total, composed server-side. labelKey is an i18n key, not a rendered sentence.',
    });

/** One kind of cost and its money. Pinned to `stock-use.ts`, which computes it. */
export const CalculatorCategoryAmountSchema = z
    .object({ category: CostCategorySchema, amount: z.number() })
    .openapi('CalculatorCategoryAmount', {
        description: 'Money of one cost category, in the currency of the object that carries it.',
    });
assertMirrors<Equals<z.infer<typeof CalculatorCategoryAmountSchema>, CategoryAmount>>();

export const CalculatorStockUseSchema = z
    .object({
        total: z.number().openapi({
            description:
                'Everything used from the store that has a price, all harvest years, whether or not a crop carries it. Equals the sum of `byCategory`, and the sum of `byCrop` plus `withoutParcel`.',
        }),
        currency: z.string(),
        byCategory: z.array(CalculatorCategoryAmountSchema),
        byCrop: z
            .array(z.object({ commodity: z.enum(CANONICAL_COMMODITIES).nullable(), amount: z.number() }))
            .openapi({
                description:
                    'Per crop of the harvest year the work belongs to. `commodity: null` is stock used on a parcel with no crop recorded for that year, or with a crop this product has no name for.',
            }),
        unpriced: z
            .object({
                count: z.number(),
                products: z.array(z.string()),
                lots: z.array(z.object({ lotId: z.string(), lotCode: z.string(), productName: z.string() })),
            })
            .openapi({
                description:
                    'Uses with no price. They are in NO amount here, so a non-zero `count` makes `total` a floor. Typing a price on the lot puts them in on the next read.',
            }),
        withoutParcel: z.number().openapi({
            description: 'Used with no parcel recorded, so no crop can carry it.',
        }),
        replacedByTyped: z
            .array(
                z.object({
                    commodity: z.enum(CANONICAL_COMMODITIES),
                    category: CostCategorySchema,
                    amount: z.number(),
                }),
            )
            .openapi({
                description:
                    'Used stock that is NOT in the crop costs, because the farmer typed a cost of the same category for the same crop and season. It IS in `total`, `byCategory` and `byCrop`.',
            }),
        otherCurrencies: z.array(z.string()).openapi({
            description: 'Currencies whose uses are in no amount here. Nothing is converted.',
        }),
        capped: z.boolean().openapi({
            description: 'True when the read hit its limit and the figures cover part of the use.',
        }),
    })
    .openapi('CalculatorStockUse', {
        description:
            'What left the store as inputs, valued at the lot’s current price. It is a cost of USE and is already inside the crop costs (less `replacedByTyped`), so never add it to them, and never add it to `cashOut`, which is what was PAID.',
    });
assertMirrors<Equals<z.infer<typeof CalculatorStockUseSchema>, StockUseSummary>>();

export const CalculatorRowSchema = z
    .object({
        /**
         * DERIVED from the canonical vocabulary, not `string`.
         *
         * The interface said `string`, but `CommodityNetWorthRow.commodity` is
         * `CanonicalCommodity` and the usecase resolves every row through
         * `resolveCanonical`, so a non-canonical value cannot reach here. A
         * client generating types off this now gets the closed set the server
         * actually emits instead of an open string it has to guess at.
         */
        commodity: z.enum(CANONICAL_COMMODITIES),

        pricePerTonne: z.number().nullable(),
        priceCurrency: z.string().nullable(),
        /**
         * A bare DAY, not an instant: `MarketReference.observedAt` passed
         * straight through. The two date formats in this payload are genuinely
         * different — `generatedAt` is an instant, this is a day — so declaring
         * either as the other breaks a client that parses strictly.
         */
        priceObservedAt: z.string().date().nullable(),
        priceSource: z.string().nullable(),

        standingCropAreaHa: z.number(),

        occupiedAreaHa: z.number().openapi({

            description:

                'Hectares the crop OCCUPIES — every parcel it is on (its plantings if a parcel has any, else the parcel itself). NOT `standingCropAreaHa`, which is the area whose expected YIELD is counted and is the denominator for value figures only. Multiply a typed per-decare cost rate by THIS: the other is 0 on a farm with no yield estimates, so the product would be 0.',

        }),
        standingCropExpectedKg: z.number(),
        farmYieldKgPerDca: z.number().nullable().openapi({
            description: 'What the farm expects this crop to yield in `harvestYear`, кг/дка, one number for all its land with the crop. Set with `PUT /grain/expected-yields`. A planting with a yield of its own keeps it, so the harvest need not be this times the area. Null: not entered.',
        }),
        standingCropValue: z.number().nullable(),
        perArea: PerAreaFiguresSchema,
        breakEven: BreakEvenFiguresSchema,

        grainOnHandTonnes: z.number(),
        grainOnHandValue: z.number().nullable(),
        supportValue: z.number().openapi({ description: 'Expected subsidies on the crop’s land, inside `netWorth`, the income and the margin per decare. 0 when there are none, or no euro price to add them to; `support` has the sum all the same.' }),

        rentCostProduceKg: z.number(),
        rentCostProduceValue: z.number().nullable(),
        payrollAllocated: z.boolean(),
        cashCostTotal: z.number(),

        /**
         * Carried with their COUNTS rather than collapsing into
         * `costUncertainty`: the state says the cost is a floor, these say by
         * how many records and why.
         */
        unvaluedNoUnitCost: z.number(),
        unvaluedUnitMismatch: z.number(),
        unattributedCostEntries: z.number().openapi({
            description:
                'Cost entries that reached NO commodity, farm-wide. The SECOND reason ' +
                '`cashCostTotal` is a floor rather than a total: an unattributed cost is ' +
                'missing from EVERY per-commodity figure, so the same count rides every row. ' +
                'Non-zero means read the cost — and anything divided by it — as "at least". ' +
                'Distinct from `unallocatedToCrop`, which is land with no crop and is NOT a ' +
                'floor: that spread is deliberately not redistributed, so each commodity’s ' +
                'share stays exact.',
        }),

        netWorth: z.number().nullable(),
        /**
         * English, authored by the usecase — the FALLBACK for a code the
         * client does not recognise. A client that renders this INSTEAD of
         * translating the code shows English to a Bulgarian operator; that is
         * PARITY.md Gap 1 and the reason the code below exists.
         */
        netWorthUnavailableReason: z.string().nullable(),
        /** Machine-readable reason. Translate this; fall back to the English. */
        netWorthUnavailableCode: z.string().nullable(),
        netWorthUnavailableParams: z.record(z.string(), z.string()).nullable(),

        netUncertainty: UncertaintyStateSchema,
        costUncertainty: UncertaintyStateSchema,
        /** Real ISO codes only — the internal rent sentinel is already gone. */
        costCurrencyCodes: z.array(z.string()),
        /** True when rent currency was the sentinel, stated in its own words. */
        rentCurrencyUnknown: z.boolean(),
        /** Whether the rent-in-grain term is part of this farm's arithmetic. */
        showProduceRent: z.boolean(),
        costBreakdown: z.array(CalculatorCostSliceSchema),
        stockUseByCategory: z.array(CalculatorCategoryAmountSchema).openapi({
            description:
                'The part of `cashCostTotal` that is stock used on this crop, by category, after a typed cost replaced its own category. It is already inside the `field` slice of `costBreakdown`: a composition, not a further term.',
        }),
    })
    .openapi('CalculatorRow', {
        description:
            'One commodity’s net-worth answer. Figures are accompanied by an uncertainty state rather than presented bare: netUncertainty and costUncertainty say whether a number is exact, a floor, a ceiling, apportioned, partial or refused. A refused net worth carries a CODE to translate and English to fall back to.',
    });

export const CalculatorExclusionsSchema = z
    .object({
        plantingsMissingYieldEstimate: z.array(ExclusionEntrySchema),
        plantingsUnknownCommodity: z.array(ExclusionEntrySchema),
        lotsUnresolvedUnit: z.array(ExclusionEntrySchema),
        lotsUnknownCommodity: z.array(ExclusionEntrySchema),
        commoditiesWithNoPrice: z.array(ExclusionEntrySchema),
        leasesUnresolvedRent: z.array(ExclusionEntrySchema),
        leasesUnattributed: z.array(ExclusionEntrySchema),
        leasesProduceRentUnpriced: z.array(ExclusionEntrySchema),
        payrollUnattributable: z.array(ExclusionEntrySchema),
    })
    .openapi('CalculatorExclusions', {
        description:
            'Every record left OUT of the figures, by class, each naming the id and a label. This is what makes the totals auditable: a farm can see what was not counted rather than wondering why a number looks low.',
    });

export const CalculatorCashOutLineSchema = z
    .object({
        currency: z.string(),
        amount: z.number(),
        categories: z.array(z.string()),
    })
    .openapi('CalculatorCashOutLine', {
        description: 'One currency’s worth of money that actually left the bank.',
    });

export const CalculatorSupportSchema = z
    .object({
        currency: z.literal('EUR'),
        /** The crops' sums together, so what the farm gets. */
        amount: z.number(),
        crops: z.array(
            z.object({
                commodity: z.string(),
                amount: z.number(),
                lines: z.array(
                    z.object({
                        scheme: z.string(),
                        label: z.object({ bg: z.string(), en: z.string().optional() }),
                        campaign: z.number().int(),
                        amount: z.number(),
                        /** The decares the sum is for: the crop's own, or its share of the farm's first 300. */
                        areaDca: z.number(),
                        /** The crop has only a share of the farm's first hectares. */
                        shared: z.boolean(),
                        /** The crop's land left out: parcels too small for this payment. */
                        smallParcelsDca: z.number(),
                        perDaEurCents: z.number().int(),
                        /** The published figure was in leva. */
                        converted: z.boolean(),
                        note: z.object({ bg: z.string(), en: z.string().optional() }).nullable(),
                    }),
                ),
            }),
        ),
    })
    .openapi('CalculatorSupport', {
        description:
            'What the published support rates come to on the land each crop occupies, in euro. An ESTIMATE, counted as income in each row’s `supportValue` and `netWorth`: eligibility is the paying agency’s decision, so say that it is expected and not paid. The redistributive payment covers the first 300 decares of the whole farm, so the crops share those by area — do not multiply its rate by a crop’s area. A crop with no scheme is absent.',
    });

export const CalculatorDataSchema = z
    .object({
        /** A full instant — `new Date().toISOString()` at the usecase. */
        generatedAt: z.string().datetime(),
        seasonId: z.string().nullable(),
        harvestYear: z.number().int().openapi({ description: 'The harvest the expected yields are for: from October on, next year\'s.' }),
        rows: z.array(CalculatorRowSchema),
        /** The farm-level answer — one total per currency, folded server-side. */
        farm: z.object({
            totals: z.array(FarmNetWorthTotalSchema),
            perArea: FarmPerAreaFiguresSchema,
            refusedWithoutCurrency: z.array(z.string()),
        }),
        exclusions: CalculatorExclusionsSchema,
        /**
         * Farm-wide DISTINCT counts, NOT the sum of the rows'. One transaction
         * attributed to two commodities is 1 here and 1 on each row, so summing
         * the rows would double it. Deliberately not an exclusion class:
         * nothing was excluded — the stock moved and the planting is counted,
         * only the money is missing.
         */
        unvalued: z.object({ noUnitCost: z.number(), unitMismatch: z.number() }),
        /**
         * What LEFT THE BANK, per currency. Its own figure and NEVER added to
         * any cost line: crop cost is consumption-based and rent cost is a
         * lease-terms accrual, so folding a purchase in would bill the same
         * money twice.
         */
        cashOut: z.array(CalculatorCashOutLineSchema),
        /** What was USED, and so the other half of the rule above: never added to `cashOut`. */
        stockUse: CalculatorStockUseSchema,
        /**
         * Cost that landed on land carrying no crop. Carried BECAUSE the rows
         * are short by exactly this: a spread conserves the amount across
         * `rows + this`, so a consumer printing only the rows would show a cost
         * that SHRANK when the farmer changed how it spreads.
         */
        unallocatedToCrop: z.object({
            amount: z.number(),
            areaHa: z.number(),
            parcelIds: z.array(z.string()),
            currencies: z.array(z.string()),
        }),
        imputedLandCharge: ImputedLandChargeSchema,
        support: CalculatorSupportSchema,
        /** True when any batched read hit its cap — the figures cover PART of the farm. */
        truncated: z.boolean(),
    })
    .openapi('CalculatorData', {
        description:
            'The grain net-worth calculator’s whole answer. Every figure is a number, string, boolean or array thereof — no Decimal and no Date crosses this boundary. Read `truncated` before trusting a total: when it is true the figures cover only part of the farm. Read `unallocatedToCrop` too — the per-commodity rows are short by exactly that amount, so a client showing only rows displays a cost that shrinks when the farmer changes how it spreads.',
    });
