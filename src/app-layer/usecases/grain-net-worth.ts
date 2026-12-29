import {
    allocateByWeights,
    computeAreaWeights,
    occupiedAreaHaByTarget,
    spreadOverParcels,
} from '@/lib/grain/allocate';
import type { RequestContext } from '../types';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { assertCanRead } from '../policies/common';
import { getCostRollupByPlanting } from './cost-rollup';
import { getStockUseCost } from './stock-use-cost';
import { loadExpectedYields } from './expected-yield';
import { getMarketReferences } from './trends';
import type {
    ImputedLandChargeRefusalCode,
    NetWorthRefusalCode,
} from '@/lib/grain/uncertainty';
import { foldFarmTotals, type FarmNetWorthTotal } from '@/lib/grain/farm-total';
import { foldFarmPerArea, type FarmPerAreaFigures } from '@/lib/grain/farm-per-area';
import {
    categoryAmounts,
    summariseStockUse,
    type CategoryAmount,
    type ReplacedUse,
    type StockUseShare,
    type StockUseSummary,
} from '@/lib/grain/stock-use';
import { computePerArea, type PerAreaFigures } from '@/lib/grain/per-area';
import { computeBreakEven, type BreakEvenFigures } from '@/lib/grain/break-even';
import {
    buildExclusionLabels,
    type ExclusionEntry,
} from '@/lib/grain/exclusion-labels';
import {
    CANONICAL_COMMODITIES,
    isCanonicalCommodity,
    normalizeCommodity,
    type CanonicalCommodity,
} from '@/lib/market/commodity-vocabulary';
import { summarizePlannedYield, type PlannedYieldInputRow } from '@/lib/planning/planned-yield';
import { resolveRentBasis, type RentBasisLease } from '@/lib/grain/rent-basis';
import { EXCHANGE_CURRENCY } from '@/lib/exchange/currency';
import { farmSupport, type FarmSupport } from '@/lib/agro/benchmarks/farm-support';
import { UNKNOWN_RENT_CURRENCY } from '@/lib/grain/cost-metrics';
import { canonicalCostCurrency, normaliseCostToEur } from '@/lib/grain/currencies';
import { canConvert, convert } from '@/lib/units/unit-conversion';
import { dcaToHa } from '@/lib/agro/rate-calc';
import { currentHarvestYear, seasonHarvestYear } from '@/lib/grain/harvest-year';
import type { CostAllocationBasis, CostCategory, Prisma } from '@prisma/client';
import {
    costSeasonKeys,
    cropSeasonKey,
    seasonKeyOfUse,
    type SeasonWindow,
} from '@/lib/grain/cost-season-key';

/**
 * Grain net worth — COST_METRICS.GRAIN_NET_WORTH (src/lib/grain/cost-metrics.ts).
 *
 * The fourth cost definition this product reports, and the first to include
 * OVERHEADS: land rent (`ParcelLease`, via `resolveRentBasis`) and payroll
 * (`CostEntry` rows in the PAYROLL category) alongside the attributed field cost
 * reused verbatim from `getCostRollupByPlanting` and the stock used on the crop
 * (`stock-use-cost.ts`). Its cost figure will NOT match
 * `COST_METRICS.ATTRIBUTED_CROP_COST` for the same season whenever rent or
 * payroll is present — see cost-metrics.ts's "fourth metric" section for why
 * that is intentional, not a bug.
 *
 * Per commodity, this reports:
 *
 *   1. STANDING CROP (expected) — `plannedYieldKgPerHa × Σ areaHa` over the
 *      plantings growing that commodity, valued at the current market price.
 *      Reuses `summarizePlannedYield`, called once PER commodity group so a
 *      planting with no estimate is excluded (not zeroed) from its own
 *      commodity's total — never silently dropped.
 *   2. GRAIN ON HAND (actual) — `InventoryLot.quantityOnHand` for
 *      HARVESTED_PRODUCE lots, converted to tonnes via the lot's OWN unit
 *      (`@/lib/units/unit-conversion`), never assumed to already be tonnes.
 *      A lot whose unit cannot be resolved to a WEIGHT unit is excluded and
 *      named, not coerced.
 *   3. COSTS — four sources, kept as separate figures rather than folded
 *      into one silently-blended number:
 *        - `attributedCropCost` is two halves. The money typed on a journal
 *          entry is `getCostRollupByPlanting`'s `logEntryCost`, summed per
 *          commodity. The stock used is `stock-use-cost.ts`'s read, NOT the
 *          rollup's: the rollup reaches a movement only through a planting
 *          and at the price stored that day, and most farms here have parcels
 *          with a crop and no plantings. Reading the rollup's stock half too
 *          would bill the same bag twice.
 *        - `typedCropCost` — the farmer's own per-crop figure (a `CROP`-basis
 *          `CostEntry`). It replaces the used stock of the SAME kind, crop
 *          and season, and nothing else; `stockUse.replacedByTyped` says by
 *          how much.
 *        - `rentCostMoneyAmount` / `rentCostProduceKg` — a lease's rent,
 *          resolved to an annual per-hectare figure by `resolveRentBasis`
 *          and attributed `ParcelLease.parcelId → Parcel → Planting`, split
 *          pro-rata by area across the parcel's plantings when more than
 *          one shares it. `ParcelLease` carries NO currency column (see
 *          rent-basis.ts), so money rent's currency is genuinely unknown —
 *          it is reported separately and never assumed to match the cost
 *          currency (see the currency section below).
 *        - `payrollCost` — `CostEntry` rows in the PAYROLL category, except
 *          the CROP-basis ones, which are `typedCropCost` and counted there.
 *          WHERE a row spreads is the farmer's choice, held in
 *          `CostEntry.allocationBasis` (see `CostAllocationBasis`):
 *            · TARGET (the default, and every row written before the
 *              column existed) — directly-linked (`plantingId`/`seasonId`)
 *              rows attribute straight to that planting/season;
 *              unattributed rows allocate pro-rata by AREA SHARE across
 *              the plantings in scope. Unchanged, to the cent.
 *            · HOLDING — across every live parcel of the tenant, owned and
 *              leased alike.
 *            · PARCEL_SUBSET — across the parcels chosen on the entry
 *              (`CostEntryAllocationParcel`).
 *          The last two weight PARCELS and then carry each parcel's share
 *          onward to the plantings standing on it, because the report is
 *          per commodity and a commodity is only reachable through a
 *          planting — see `spreadOverParcels`. `payrollAllocated` is set on
 *          the commodity row so a reader can tell an allocation from a
 *          measurement, whichever basis produced it.
 *   4. PRICE — `getMarketReferences` (src/app-layer/usecases/trends.ts),
 *      the SAME commodity-vocabulary bridge `contract.ts` already uses.
 *      This module does not re-derive the commodity→price join.
 *   5. CURRENCY — no FX rate is ever invented. `attributedCropCost` names the
 *      currency of every journal row and every use in it, so a mix is
 *      surfaced, not hidden. `payrollCost` DOES track its own currencies
 *      precisely, because this module reads the raw PAYROLL-category
 *      `CostEntry` rows itself. Money rent's currency is unknown by construction (no column
 *      on `ParcelLease`) and is folded into `cashCostCurrencies` under the
 *      literal sentinel `'UNKNOWN'` rather than assumed to match anything —
 *      that keeps it visible in `cashCostCurrencyMixed` without inventing a
 *      label. `netWorth` is computed ONLY when the cash-cost currencies are
 *      a single, known currency that equals the market price's currency;
 *      otherwise it is `null` with `netWorthUnavailableReason` stating why.
 *   6. PAYROLL ALLOCATION — see (3) above.
 *   7. EXCLUSIONS — every named exclusion in `GrainNetWorthExclusions` is a
 *      COUNT, never a silent zero: plantings with no yield estimate,
 *      plantings whose crop has no canonical commodity, lots whose unit
 *      didn't resolve to a mass, commodities with no price, leases whose
 *      rent unit didn't resolve, leases with nothing to attribute their
 *      rent to, produce-denominated rent that could not be valued (no price
 *      for its commodity — produce rent IS valued via the price series when
 *      one exists, per the brief: "you hold prices, so you are the right
 *      layer to value it"), and payroll rows with nothing to allocate
 *      against.
 *   8. QUERY SHAPE — every read here is a single BOUNDED `findMany`/batched
 *      `id: { in: [...] }` lookup; nothing reads inside a loop (see the
 *      inline comments at each call site).
 *   9. LAND WITH NO CROP — `unallocatedToCrop`. A spread reaches parcels
 *      that have no in-scope, known-commodity planting, and rent reaches
 *      leases whose parcel has none. That money is REPORTED beside the
 *      rows rather than redistributed onto the crops: pushing it back
 *      would make idle land free and make the remaining crop look more
 *      expensive the more land is left fallow, which is backwards as a
 *      decision aid. `Σ rows + unallocatedToCrop` is what conserves — a
 *      consumer must print the bucket, not drop it.
 *  10. IMPUTED LAND CHARGE — `COST_METRICS.IMPUTED_LAND_CHARGE`. Rent
 *      priced onto land the farm OWNS, at the rate its own leases
 *      establish. It is NOT in `cashCostTotal` and NOT in `netWorth`: no
 *      lev leaves the bank, and `cashCostTotal` is exactly the FOUR cash
 *      terms named below (the fourth is #1530's typed per-crop figure). Reported beside, refused (never zeroed) when the farm
 *      has no resolved money lease to take a rate from.
 *
 * `getCostRollupByPlanting` and `getMarketReferences` are called as SIBLING
 * usecases (their own I/O), not nested inside this module's own
 * `runInTenantContext` — nesting two `$transaction` calls would hold two
 * pool connections for one logical read. This mirrors how `contract.ts`
 * composes `getMarketReferences` and how `portfolio-grain.ts` composes
 * `getPortfolioData`: usecases compose other usecases' RESULTS, not their
 * transactions.
 */

// ─── Bounds (read one past the cap, slice, report `truncated`) ──────────
const PLANTING_TAKE = 2000;
const LOT_TAKE = 2000;
const LEASE_TAKE = 2000;
const PAYROLL_TAKE = 2000;
/**
 * Seasons read to resolve a typed cost's season (#1530).
 *
 * A farm's seasons are one row per crop year, so this is generous by two
 * orders of magnitude; it exists because every read here is bounded, not
 * because the number is in doubt. Truncation reaches the same `truncated`
 * disclosure as every other capped read — a missing season would silently
 * push a typed cost onto its calendar-year key, where it supersedes different
 * plantings.
 */
const SEASON_TAKE = 500;
const UNIT_TAKE = 200;
/** Matches `listTenantParcelOptions` — the tenant's whole live land base. */
const PARCEL_TAKE = 5000;
/** `PAYROLL_TAKE` entries × 10 chosen parcels apiece, generously. */
const ALLOCATION_TAKE = 20_000;

/** `InventoryLot.unitId` target — `Location.capacityTonnes` / grain figures are tonnes. */
const TONNES_UNIT_KEY = 't';
const KG_PER_TONNE = 1000;

// `UNKNOWN_RENT_CURRENCY` is still READ here and no longer PRODUCED, which is
// a distinction worth stating where the old comment stood.
//
// `ParcelLease` still has no currency column — that part has not changed. What
// changed is that the UNIT answers the question: `MONEY_RENT_UNIT_CURRENCY`
// maps `€/дка` to EUR and `лв/дка` to BGN, and `resolveRentBasis` returns only
// the first as money. So a money rent arrives here already labelled, and the
// sentinel has no producer on this path.
//
// #2793 closed the one change that would have given it one. That change was
// named here in advance — "adding a foreign money unit to
// `MONEY_RENT_UNIT_CURRENCY` with no conversion for it" — and it is exactly
// what removing the fixed peg did to `лв/дка`, which had been converted at
// 1.95583 until then. `resolveRentBasis` refuses such a unit rather than
// returning it unlabelled, so a lev lease arrives at `computeRent` as
// `resolved: false` and lands in `leasesUnresolvedRent` with a reason, which
// is a NAMED exclusion rather than an unlabelled figure.
//
// The CONSUMER remains and is deliberately untouched: the
// `RENT_CURRENCY_UNRECORDED` branch below still withholds net worth if a
// money rent ever arrives unlabelled. It is a guard with no producer and no
// longer with an obvious way to acquire one — the refusal is upstream of it
// now — so treat it as defence in depth rather than as a branch waiting for
// a case.
//
// The DTO's `rentCurrencyUnknown` is therefore always false today. Confirmed
// with the iOS session before changing it: the phone reads that flag per crop
// and per response (`CalculatorView.swift:423`) and caches nothing, so a
// field that stops being true simply stops rendering its line.

/** Prisma `Decimal | number | null | undefined` → plain number (0 for nullish). */
function dec(v: unknown): number {
    if (v == null) return 0;
    if (typeof v === 'number') return v;
    const n = Number((v as { toString(): string }).toString());
    return Number.isFinite(n) ? n : 0;
}

/** Same nullish-preserving coercion as `dec`, but keeps `null` as `null`. */
function decOrNull(v: unknown): number | null {
    if (v == null) return null;
    return dec(v);
}

function round2(n: number): number {
    return Math.round(n * 100) / 100;
}
function round3(n: number): number {
    return Math.round(n * 1000) / 1000;
}

/** Sort commodities in the product's canonical catalogue order. */
function byCanonicalOrder(a: CanonicalCommodity, b: CanonicalCommodity): number {
    return CANONICAL_COMMODITIES.indexOf(a) - CANONICAL_COMMODITIES.indexOf(b);
}

// ─── Exclusions ───────────────────────────────────────────────────────

/**
 * The RAW shape the compute functions collect — ids, plus the one or two
 * extra facts each class carries. Internal: the published contract is
 * {@link GrainNetWorthExclusions}, whose entries carry a human LABEL.
 *
 * Kept separate rather than labelling in place because the compute
 * functions run before the label sources are assembled, and threading
 * lookup maps through five of them to save one pass would be a worse
 * trade than the pass.
 */
interface RawExclusions {
    /** Plantings with a known commodity but no `plannedYieldKgPerHa` or no
     *  `areaM2` — excluded, not zeroed, from standing crop. */
    plantingsMissingYieldEstimate: string[];
    /** Plantings (touched by standing crop, cost, rent, or payroll
     *  attribution) whose crop names no canonical commodity. */
    plantingsUnknownCommodity: string[];
    /** HARVESTED_PRODUCE lots whose unit did not resolve to a WEIGHT unit
     *  convertible to tonnes. */
    lotsUnresolvedUnit: Array<{ lotId: string; unitKey: string | null }>;
    /** HARVESTED_PRODUCE lots whose item name names no canonical commodity. */
    lotsUnknownCommodity: string[];
    /** Commodities this calculation touched with NO current market price —
     *  nothing here could be valued in money. */
    commoditiesWithNoPrice: string[];
    /** Leases whose rent could not be resolved to a per-hectare figure —
     *  `resolveRentBasis`'s own refusal reason. */
    leasesUnresolvedRent: Array<{ leaseId: string; reason: string }>;
    /** Leases whose parcel has no in-scope planting with a known commodity
     *  to attribute the resolved rent to. */
    leasesUnattributed: string[];
    /**
     * `CROP`-basis cost entries naming no resolvable commodity (#1530).
     *
     * The wire validator refuses these, so a row here was written before that
     * existed or by a script that bypassed it. Counted rather than dropped
     * because such an entry has NO commodity to sum onto: it is money the farm
     * recorded that reaches no figure, which is the defect #1530 was filed
     * about, and a silent `continue` would reintroduce it.
     */
    typedCostNoCommodity: string[];
    /**
     * Plantings whose consumption-derived cost was SUPERSEDED by a typed
     * figure for the same (commodity, season) (#1530).
     *
     * Not an error and not a loss — it is the owner's exclusivity ruling
     * working, with the typed figure winning. It is reported because the
     * alternative is a cost total that silently stopped including measured
     * consumption, which reads exactly like a farm that recorded none.
     */
    consumptionSupersededByTyped: string[];
    /** Leases paying produce rent (кг/дка) whose commodity has no market
     *  price — the mass could not be valued, so it is excluded from cost
     *  rather than blended with money. */
    leasesProduceRentUnpriced: string[];
    /** Payroll rows with no in-scope planting (direct link or pro-rata
     *  target) to attribute to any commodity. */
    payrollUnattributable: string[];
}

function emptyExclusions(): RawExclusions {
    return {
        plantingsMissingYieldEstimate: [],
        plantingsUnknownCommodity: [],
        lotsUnresolvedUnit: [],
        lotsUnknownCommodity: [],
        commoditiesWithNoPrice: [],
        leasesUnresolvedRent: [],
        leasesUnattributed: [],
        typedCostNoCommodity: [],
        consumptionSupersededByTyped: [],
        leasesProduceRentUnpriced: [],
        payrollUnattributable: [],
    };
}

// ─── Result shape ─────────────────────────────────────────────────────

export interface CommodityNetWorthRow {
    commodity: CanonicalCommodity;

    /** Latest market reference, per tonne — from `getMarketReferences`. */
    pricePerTonne: number | null;
    priceCurrency: string | null;
    priceObservedAt: string | null;
    priceSource: string | null;

    // ── 1. Standing crop (expected) ──
    standingCropAreaHa: number;
    /**
     * Land this commodity OCCUPIES, hectares — NOT `standingCropAreaHa` (#1512).
     *
     * `standingCropAreaHa` is the area whose expected YIELD is counted, and is
     * the right denominator for a VALUE figure. This is every parcel the crop
     * is on, and is the right denominator for a COST rate.
     *
     * A client multiplying a per-decare rate by an area wants THIS one: the
     * other is 0 on a farm with no yield estimates, so the product would be 0
     * and a typed rate would book nothing.
     */
    occupiedAreaHa: number;
    standingCropExpectedKg: number;
    standingCropPlantingIds: string[];
    /** What the farm expects this crop to yield this harvest year, one number for all its land (#4085). Null: not entered. */
    farmYieldKgPerDca: number | null;
    /** `standingCropExpectedKg / 1000 × pricePerTonne`; null with no price. */
    standingCropValue: number | null;
    /** Per-decare figures over the terms that share this area — see
     *  `@/lib/grain/per-area`. Deliberately NOT net worth per dca. */
    perArea: PerAreaFigures;
    /** The price this crop must fetch to clear its cost, against the price
     *  it currently fetches — see `@/lib/grain/break-even`. */
    breakEven: BreakEvenFigures;

    // ── 2. Grain on hand (actual) ──
    grainOnHandTonnes: number;
    grainOnHandLotIds: string[];
    /** `grainOnHandTonnes × pricePerTonne`; null with no price. */
    grainOnHandValue: number | null;
    /** Expected subsidies on the crop's land (owner, 2026-12-29: they are income), in `priceCurrency`. 0 when none can be added. */
    supportValue: number;

    // ── 3. Costs ──
    /** Reused verbatim from `getCostRollupByPlanting`, summed per commodity. */
    attributedCropCost: number;
    attributedCropCostCurrencies: string[];
    /** True when the journal money and the used stock of this crop were
     *  recorded in more than one currency. */
    attributedCropCostCurrencyMixed: boolean;
    /**
     * The used-stock part of `attributedCropCost`, by kind, largest first. NET
     * of what a typed cost replaced, so it adds up to its place in the total;
     * the rest of `attributedCropCost` is money typed on journal entries.
     */
    stockUseByCategory: CategoryAmount[];

    /**
     * The farm's own typed per-crop cost (#1530) — the FOURTH slice of
     * `cashCostTotal`.
     *
     * Reported as its own figure rather than folded into
     * `attributedCropCost`, because every surface that prints the total
     * prints the slices beside it: folding would leave the printed slices
     * short of the printed total, which is the contradiction #556 exists to
     * prevent.
     *
     * A typed figure and the measured use OF THE SAME KIND are mutually
     * exclusive per crop and season, with the typed one winning — owner
     * ruling 2026-10-10, narrowed to the same category on 2026-12-24. So a
     * crop can carry both: typed fuel beside measured fertiliser.
     */
    typedCropCost: number;
    typedCropCostCurrencies: string[];

    /** Money-denominated (€/дка) rent attributed to this commodity's
     *  plantings, in EURO. `€/дка` is the only money unit that reaches here:
     *  a `лв/дка` lease is refused by `resolveRentBasis` since #2793 and lands
     *  in `leasesUnresolvedRent` instead of being converted at the peg. */
    rentCostMoneyAmount: number;
    /** Produce-denominated (кг/дка) rent attributed to this commodity's
     *  plantings, in kilograms — a MASS, never added to money directly. */
    rentCostProduceKg: number;
    /** `rentCostProduceKg / 1000 × pricePerTonne`; null when kg > 0 but no
     *  price exists (see `leasesProduceRentUnpriced`); 0 when there is no
     *  produce rent to value. */
    rentCostProduceValue: number | null;

    payrollCost: number;
    payrollCostCurrencies: string[];
    payrollCostCurrencyMixed: boolean;
    /** True when ANY part of `payrollCost` came from pro-rata allocation
     *  rather than a direct plantingId/seasonId link. */
    payrollAllocated: boolean;

    /** `attributedCropCost + rentCostMoneyAmount + payrollCost` — a
     *  magnitude sum, same "sum regardless of mix, flag the mix" contract
     *  cost-rollup itself uses. NEVER assume this shares a currency with
     *  `pricePerTonne` — check `cashCostCurrencies`. */
    cashCostTotal: number;
    /** Every currency contributing to `cashCostTotal`. May contain the
     *  literal `'UNKNOWN'` sentinel for money rent (see module docblock). */
    cashCostCurrencies: string[];
    cashCostCurrencyMixed: boolean;

    /**
     * `COST_METRICS.IMPUTED_LAND_CHARGE` — rent priced onto the land this
     * commodity occupies that the farm OWNS, at the rate the farm's own
     * money leases establish.
     *
     * Deliberately NOT a term in `cashCostTotal`, and NOT in `netWorth`:
     * **no lev leaves the bank.** That is the whole test, and the only one.
     *
     * This paragraph used to argue the point by COUNTING — "cashCostTotal is
     * exactly three terms, so a fourth would leave the printed slices short
     * of the printed total". #1530 added a fourth term and the count is
     * therefore gone, but the principle it was standing on is not: every
     * surface that prints the total prints the slices beside it, so each
     * slice must be a real cash term and all of them must sum to the total.
     * A cash figure belongs inside and is printed; an imputed one does not
     * belong at all. #1530's typed per-crop cost passes that test (the
     * farmer paid it); this does not.
     *
     * Keeping the count in the argument would have made the next cash term
     * look like a violation of the rule, which is the opposite of what the
     * rule says. It is not a rent ACCRUAL either: `resolveRentBasis` prices
     * an obligation the farmer really owes, this prices one that does not
     * exist.
     *
     * Null — never zero — when the farm has no resolved money lease to
     * take a rate from; a zero would say owned land is free, which is the
     * defect this figure exists to fix. See
     * `imputedLandChargeRefusalCode`.
     */
    imputedLandCharge: number | null;
    /** The owned land under this commodity, in hectares. */
    imputedLandChargeAreaHa: number;
    /** The observed rate applied, or null when there is none. */
    imputedLandChargePerHa: number | null;
    imputedLandChargeRefusalCode: ImputedLandChargeRefusalCode | null;

    /** `standingCropValue + grainOnHandValue - rentCostProduceValue`, all
     *  in `priceCurrency` — which is the CANONICAL code since #2546, so for a
     *  farm whose market price is in lev these are euro figures and
     *  `priceCurrency` reads `EUR`. The three terms are derived from one
     *  normalised `pricePerTonne`, so they cannot disagree with each other.
     *  Null when `pricePerTonne` is null. */
    /**
     * CONSUMPTION movements attributed to this commodity that could not be
     * valued, split by cause: the lot carried no `unitCostAmount`, or the
     * lot's unit disagreed with the product's default unit.
     *
     * These do NOT change any figure below — the stock moved and the
     * planting is counted, only the money is missing. They are the reason
     * `attributedCropCost` (and therefore `cashCostTotal`) is a FLOOR
     * rather than a total, and why `netWorth` reads high when they are
     * non-zero. A surface showing the cost must show these beside it.
     */
    unvaluedNoUnitCost: number;
    unvaluedUnitMismatch: number;
    /**
     * Cost entries that reached NO commodity, farm-wide. The SECOND reason
     * `cashCostTotal` is a floor, and it was invisible until #1530: a cost
     * that could not be attributed is missing from EVERY per-commodity
     * figure, so the same count rides every row rather than being split
     * between them.
     *
     * Deliberately not `unallocatedToCrop`'s parcels: a spread landing on
     * idle land is not redistributed by design, so each commodity's share is
     * exact and only the farm total is split. Qualifying that would mark a
     * right figure as incomplete.
     */
    unattributedCostEntries: number;

    netAssetPosition: number | null;
    /** `netAssetPosition - cashCostTotal`, computed ONLY when the cash costs
     *  are a single known currency equal to `priceCurrency`.
     *
     *  Since #2546 that is no longer an equality between two RAW labels: both
     *  sides are brought to euro first — the cost rows at their read site, the
     *  price at its — and the comparison is between canonical codes. So a farm
     *  recording euro three ways, or recording lev against a lev price, now
     *  gets a figure where it previously got a refusal.
     *
     *  No FX is still ever invented. The lev is on a currency board at a fixed
     *  statutory rate, which is why it converts; a genuinely foreign currency
     *  has no rate here, keeps its own code, and still refuses. Null then; see
     *  `netWorthUnavailableReason`. */
    netWorth: number | null;
    /**
     * The English sentence, authored here. It is the FALLBACK, not dead
     * weight: a client that does not recognise `netWorthUnavailableCode`
     * — an older bundle against a newer server — must still be able to
     * explain itself, because "a refusal is always explained" is the
     * property the calculator is built around. An untranslated
     * explanation beats a bare em-dash.
     */
    netWorthUnavailableReason: string | null;
    /** Machine-readable reason, for the client to translate. */
    netWorthUnavailableCode: NetWorthRefusalCode | null;
    /** Interpolation values for the translated reason, if it takes any. */
    netWorthUnavailableParams: Record<string, string> | null;
}

/**
 * One currency's worth of cash out. `categories` names which kinds of
 * spend contributed, so a reader can tell a fuel-heavy month from a rent
 * one without opening the register.
 */
export interface GrainCashOutLine {
    currency: string;
    amount: number;
    categories: string[];
}

/**
 * The FARM-level answer, which is what the calculator page claims to give.
 *
 * One total per currency, because this product blends none: cost-rollup
 * refuses to, prices carry their own, and there is no FX table. A refused
 * commodity is excluded from the arithmetic and named — its assets without
 * its cost would overstate the farm, and dropping it silently would report
 * a smaller number with nothing saying it is not the whole farm.
 */
export interface GrainFarmNetWorth {
    /** Biggest net first, so the farm's main currency leads. */
    totals: FarmNetWorthTotal[];
    /**
     * The farm's per-DECARE rates, folded the same way and for the same
     * reason (#2249).
     *
     * Separate from `totals` rather than a field on it because the two fold
     * differently: a total is money in one currency, while the rates have two
     * denominators and the cost side keys on `perArea.costCurrency`, which is
     * a different field from `priceCurrency`. See `lib/grain/farm-per-area`.
     */
    perArea: FarmPerAreaFigures;
    /**
     * Refused commodities with no price currency either — the "no market
     * price" case, which belongs to no currency bucket. Reported here so
     * the omission is still visible.
     */
    refusedWithoutCurrency: string[];
}

/**
 * Excluded records, each with a label a person can recognise.
 *
 * Every class is the SAME shape now. It used to be three — a bare string,
 * `{lotId, unitKey}`, `{leaseId, reason}` — which forced the renderer to
 * branch on structure to work out what it was holding, and produced a
 * monospace list of cuids either way.
 */
export interface GrainNetWorthExclusions {
    plantingsMissingYieldEstimate: ExclusionEntry[];
    plantingsUnknownCommodity: ExclusionEntry[];
    lotsUnresolvedUnit: ExclusionEntry[];
    lotsUnknownCommodity: ExclusionEntry[];
    /** The `id` is the commodity SLUG — the client translates it. */
    commoditiesWithNoPrice: ExclusionEntry[];
    leasesUnresolvedRent: ExclusionEntry[];
    leasesUnattributed: ExclusionEntry[];
    leasesProduceRentUnpriced: ExclusionEntry[];
    payrollUnattributable: ExclusionEntry[];
    /**
     * `CROP`-basis cost entries naming no resolvable commodity (#1530).
     *
     * Money the farm recorded against a crop that reaches no figure. The wire
     * refuses these, so an entry here predates that validator or came from a
     * script — which is exactly why it is counted rather than skipped.
     */
    typedCostNoCommodity: ExclusionEntry[];
    /**
     * Plantings some of whose measured use a typed figure of the same kind
     * replaced (#1530; per kind since 2026-12-24). `stockUse.replacedByTyped`
     * says which kind and how much, and covers the parcels without a planting.
     *
     * NOT a loss and not an error — the owner's ruling working, with the
     * farmer's own figure winning. Reported because a cost total
     * that quietly stopped counting measured consumption is indistinguishable
     * from a farm that recorded none.
     */
    consumptionSupersededByTyped: ExclusionEntry[];
}

/**
 * Money that landed on land carrying no in-scope, known-commodity planting.
 *
 * Two sources, one idea: a cost spread across the holding (or a chosen
 * subset) reaching a fallow parcel, and money rent on a leased parcel with
 * nothing growing on it — the second of which this module used to drop on
 * the floor, naming only the lease.
 *
 * ── Why it is beside the rows and not inside them ───────────────────
 *
 * There is no commodity to charge. The two alternatives are both wrong:
 * dropping it makes idle land free (and makes the remaining crop look more
 * expensive the more land is idled, which is backwards as a decision aid),
 * and redistributing it onto the crops charges a crop for land it never
 * grew on. So it is reported — the `GRAIN_CASH_OUT` pattern.
 *
 * The consequence a consumer MUST honour: `Σ rows` is no longer the money
 * spent. `Σ rows + amount` is. A surface that prints the first without the
 * second is short by exactly this figure.
 *
 * The arithmetic check worth knowing: under a pure area spread,
 * `amount / areaHa` equals the per-hectare rate the cropped parcels
 * received. A discrepancy means something was concentrated.
 */
export interface GrainUnallocatedToCrop {
    amount: number;
    /** The land that absorbed it — DISTINCT parcels, counted once. */
    areaHa: number;
    parcelIds: string[];
    /** The rent half contributes EUR, never a sentinel (#2397 follow-up). */
    currencies: string[];
}

/**
 * The farm-level view of `COST_METRICS.IMPUTED_LAND_CHARGE`, so a page can
 * state the figure and its rate without re-deriving either.
 *
 * `totalAmount` is null with a `refusalCode` rather than 0: a farm with
 * owned land and no observed rent rate has an UNKNOWN opportunity cost,
 * not a zero one.
 */
export interface GrainImputedLandCharge {
    /** Area-weighted mean of the tenant's own resolved money-lease rates. */
    perHa: number | null;
    /** Owned land under a known-commodity planting, in hectares. */
    areaHa: number;
    totalAmount: number | null;
    refusalCode: ImputedLandChargeRefusalCode | null;
}

export interface GrainNetWorthResult {
    /** The harvest the farm's expected yields are for. */
    harvestYear: number;
    generatedAt: string;
    seasonId: string | null;
    rows: CommodityNetWorthRow[];
    /** The farm answer. See {@link GrainFarmNetWorth}. */
    farm: GrainFarmNetWorth;
    exclusions: GrainNetWorthExclusions;
    /**
     * Farm-wide DISTINCT counts of uses without a price, on a crop or not.
     *
     * NOT the sum of the per-row counts, and the two may legitimately
     * disagree: one use attributed to two plantings of different
     * commodities is 1 here and 1 on each row. Summing rows would
     * multiply it by the commodities it touched.
     */
    unvalued: { noUnitCost: number; unitMismatch: number };
    /**
     * Everything that left the store, on a crop or not — see
     * `src/lib/grain/stock-use.ts`. A USE, and never added to `cashOut`: that
     * is the purchase of the same bag.
     */
    stockUse: StockUseSummary;
    /**
     * What LEFT THE BANK, per currency — `COST_METRICS.GRAIN_CASH_OUT`.
     *
     * Deliberately NOT added into `cashCostTotal` on any row: crop cost is
     * consumption-based and rent cost is a lease-terms accrual, so a
     * purchase or a rent payment folded in would bill the same money
     * twice. A consumer must render it as its own figure.
     */
    cashOut: GrainCashOutLine[];
    /** See {@link GrainUnallocatedToCrop}. Printed, never dropped. */
    unallocatedToCrop: GrainUnallocatedToCrop;
    /** See {@link GrainImputedLandCharge}. Beside `cashCostTotal`, never in it. */
    imputedLandCharge: GrainImputedLandCharge;
    /** The published support on this land. An estimate, and in no net worth. */
    support: FarmSupport;
    /** True when any batched read hit its cap — the figures below cover
     *  only part of the farm. */
    truncated: boolean;
}

// ─── Internal working shapes ──────────────────────────────────────────

interface PlantingInfo {
    id: string;
    commodity: CanonicalCommodity | null;
    areaM2: number | null;
    areaHa: number;
    parcelId: string | null;
    seasonId: string | null;
    plannedYieldKgPerHa: number | null;
}

interface CommodityAcc {
    standingCropExpectedKg: number;
    standingCropAreaHa: number;
    farmYieldKgPerHa: number | null;
    standingCropPlantingIds: string[];
    /**
     * Plantings of THIS commodity dropped for a missing yield estimate.
     *
     * Needed because `cashCostTotal` still carries their cost while
     * `standingCropAreaHa` and `standingCropValue` do not — so a per-dca
     * margin over them covers more land on the cost side than the revenue
     * side. The count is what lets that figure say it is incomplete.
     */
    standingCropExcludedCount: number;
    /**
     * Land this commodity OCCUPIES — a different area from
     * `standingCropAreaHa` above, and the distinction is the whole of #1512.
     *
     * `standingCropAreaHa` is the area whose expected YIELD is counted; it is
     * set from the same `summarizePlannedYield` call as
     * `standingCropExpectedKg`, so the pair match and `standingValuePerDca` is
     * meaningful. This one is every parcel the crop is on — owner's rule: the
     * plantings on a parcel if it has any, else the parcel itself.
     *
     * A COST rate divides by THIS. A parcel growing wheat with no yield
     * estimate still costs money and still occupies land, so dividing a cost
     * by the yield-covered area under-states the rate by exactly the land the
     * farm cannot forecast — and on a farm with no real plantings that area is
     * 0, which turns a real rate into a refusal.
     */
    occupiedAreaHa: number;
    grainOnHandTonnes: number;
    grainOnHandLotIds: string[];
    attributedCropCost: number;
    attributedCropCostCurrencies: Set<string>;
    /** The used-stock part of `attributedCropCost`, by kind. */
    stockUseByCategory: Map<CostCategory, number>;
    rentCostMoneyAmount: number;
    /**
     * The currencies the money rent arrived in — always EUR, because `€/дка`
     * is the only money unit `resolveRentBasis` resolves. It used to be EUR
     * for every recognised money unit, `лв/дка` included, via the peg
     * conversion that #2793 removed; the SET is the same, by refusal now
     * rather than by conversion.
     *
     * Carried rather than assumed. This used to be the sentinel
     * `UNKNOWN_RENT_CURRENCY`, applied to any non-zero money rent regardless
     * of unit, which is why every farm with cash rent read as mixed-currency
     * and was refused a blended cost total.
     */
    rentCostMoneyCurrencies: Set<string>;
    rentCostProduceKg: number;
    produceRentLeaseIds: Set<string>;
    payrollCost: number;
    payrollCostCurrencies: Set<string>;
    /**
     * The farmer's own per-crop figure (#1530) — `cashCostTotal`'s FOURTH term.
     *
     * Kept apart from `attributedCropCost` rather than added into it, because
     * the two answer different questions and every surface that prints the
     * slices has to be able to print this one beside them. Folding it in
     * would leave the printed slices short of the printed total, which is the
     * contradiction #556 was written about.
     */
    typedCropCost: number;
    typedCropCostCurrencies: Set<string>;
    payrollAllocated: boolean;
    /** Owned land under this commodity — the imputed charge's denominator. */
    ownedAreaHa: number;
    unvaluedNoUnitCost: number;
    unvaluedUnitMismatch: number;
}

/**
 * The running bucket behind {@link GrainUnallocatedToCrop}.
 *
 * Area is kept PER PARCEL rather than summed as it arrives, because the
 * same fallow parcel absorbs a share of every spread cost — adding its
 * hectares once per entry would inflate the denominator and quietly break
 * the "same rate on both sides of the fallow line" check that proves the
 * spread was pure.
 */
interface UnallocatedAcc {
    amount: number;
    areaHaByParcel: Map<string, number>;
    currencies: Set<string>;
}

function emptyUnallocated(): UnallocatedAcc {
    return { amount: 0, areaHaByParcel: new Map(), currencies: new Set() };
}

function addUnallocated(
    acc: UnallocatedAcc,
    amount: number,
    parcelIds: readonly string[],
    areaHaOf: (parcelId: string) => number,
    currency: string,
): void {
    acc.amount += amount;
    for (const id of parcelIds) {
        if (!acc.areaHaByParcel.has(id)) acc.areaHaByParcel.set(id, Math.max(0, areaHaOf(id)));
    }
    if (amount !== 0 || parcelIds.length > 0) acc.currencies.add(currency);
}

function finalizeUnallocated(acc: UnallocatedAcc): GrainUnallocatedToCrop {
    let areaHa = 0;
    for (const v of acc.areaHaByParcel.values()) areaHa += v;
    return {
        amount: round2(acc.amount),
        areaHa: round3(areaHa),
        parcelIds: [...acc.areaHaByParcel.keys()].sort(),
        currencies: [...acc.currencies].sort(),
    };
}

function newAcc(): CommodityAcc {
    return {
        standingCropExpectedKg: 0,
        standingCropAreaHa: 0,
        farmYieldKgPerHa: null,
        occupiedAreaHa: 0,
        standingCropPlantingIds: [],
        standingCropExcludedCount: 0,
        grainOnHandTonnes: 0,
        grainOnHandLotIds: [],
        attributedCropCost: 0,
        attributedCropCostCurrencies: new Set(),
        stockUseByCategory: new Map(),
        rentCostMoneyAmount: 0,
        rentCostMoneyCurrencies: new Set(),
        rentCostProduceKg: 0,
        produceRentLeaseIds: new Set(),
        payrollCost: 0,
        payrollCostCurrencies: new Set(),
        typedCropCost: 0,
        typedCropCostCurrencies: new Set(),
        payrollAllocated: false,
        ownedAreaHa: 0,
        unvaluedNoUnitCost: 0,
        unvaluedUnitMismatch: 0,
    };
}

function ensureAcc(map: Map<CanonicalCommodity, CommodityAcc>, commodity: CanonicalCommodity): CommodityAcc {
    let acc = map.get(commodity);
    if (!acc) {
        acc = newAcc();
        map.set(commodity, acc);
    }
    return acc;
}


/** Batched-read row shapes (subset of the Prisma select). */
interface PlantingRow {
    id: string;
    areaM2: unknown;
    plannedYieldKgPerHa: unknown;
    parcelId: string | null;
    cropPlan: { seasonId: string | null; cropType: { commodityCanonical: string | null } | null } | null;
}
interface LotRow {
    id: string;
    quantityOnHand: unknown;
    unitId: string;
    item: { name: string } | null;
}
interface UnitRow {
    id: string;
    key: string;
}
interface LeaseRow {
    id: string;
    parcelId: string;
    rentAmount: unknown;
    rentUnit: string | null;
    rentUnitRaw: string | null;
    parcel: { areaHa: unknown } | null;
}
interface CostEntryRow {
    category: string;
    id: string;
    amount: unknown;
    currency: string;
    plantingId: string | null;
    seasonId: string | null;
    /** `CostAllocationBasis`. Absent on a row read by an older projection. */
    allocationBasis?: string | null;
}
interface ParcelRow {
    id: string;
    areaHa: unknown;
    cropType: string | null;
}
interface AllocationParcelRow {
    costEntryId: string;
    parcelId: string;
}

/** A live parcel, area coerced once. */
interface ParcelInfo {
    id: string;
    areaHa: number;
    /**
     * The commodity this parcel's own `cropType` names, or null.
     *
     * Resolved with `normalizeCommodity`, NOT `resolveCanonical` — and that is
     * the whole of why this field is not a one-liner. `resolveCanonical` wraps
     * `isCanonicalCommodity`, which is an exact match against lowercase slugs,
     * while the crop picker persists CAPITALISED catalogue values
     * (`src/lib/agriculture/crop-options.ts`: `'Wheat'`, `'Maize'`, `'Canola'`,
     * `'Grass'`). Measured against every one of the seven:
     *
     *     Wheat      isCanonical=false  normalize=wheat
     *     Barley     isCanonical=false  normalize=barley
     *     Canola     isCanonical=false  normalize=rapeseed
     *     Maize      isCanonical=false  normalize=maize
     *     Sunflower  isCanonical=false  normalize=sunflower
     *     Peas       isCanonical=false  normalize=peas
     *     Grass      isCanonical=false  normalize=null
     *
     * So the obvious implementation — mirroring the `resolveCanonical` call
     * three lines down, which is correct for `CropType.commodityCanonical`
     * because that column already holds a slug — resolves NOTHING on any farm
     * and ships a fallback that cannot fire. `normalizeCommodity` case-folds
     * and carries `COMMODITY_ALIASES`, which is where `canola → rapeseed`
     * lives; the picker and the market vocabulary disagree on that word
     * outright, not just on case.
     *
     * `Grass` resolving to null is correct and not a gap: a ley is a land use,
     * not a traded commodity, so its share of a spread cost stays
     * unattributable rather than being charged to a crop that does not exist.
     */
    commodity: CanonicalCommodity | null;
}

/** Resolve a `CropType.commodityCanonical` string to a validated slug, or null. */
function resolveCanonical(raw: string | null | undefined): CanonicalCommodity | null {
    return raw != null && isCanonicalCommodity(raw) ? raw : null;
}

function buildPlantingInfo(rows: readonly PlantingRow[]): Map<string, PlantingInfo> {
    const map = new Map<string, PlantingInfo>();
    for (const p of rows) {
        const areaM2 = decOrNull(p.areaM2);
        map.set(p.id, {
            id: p.id,
            commodity: resolveCanonical(p.cropPlan?.cropType?.commodityCanonical),
            areaM2,
            areaHa: areaM2 != null ? areaM2 / 10_000 : 0,
            parcelId: p.parcelId,
            seasonId: p.cropPlan?.seasonId ?? null,
            plannedYieldKgPerHa: decOrNull(p.plannedYieldKgPerHa),
        });
    }
    return map;
}

/**
 * 1. STANDING CROP — grouped by commodity, `summarizePlannedYield` called
 * once PER GROUP so an excluded planting is attributed to the right
 * commodity's exclusion list rather than a single tenant-wide bucket.
 */
function computeStandingCrop(
    plantings: readonly PlantingInfo[],
    acc: Map<CanonicalCommodity, CommodityAcc>,
    exclusions: RawExclusions,
    /** The farm's own number for the crop, for a planting that carries none. */
    farmYieldOf: (planting: PlantingInfo) => number | null,
): void {
    const byCommodity = new Map<CanonicalCommodity, PlantingInfo[]>();
    for (const p of plantings) {
        if (p.commodity == null) {
            exclusions.plantingsUnknownCommodity.push(p.id);
            continue;
        }
        let group = byCommodity.get(p.commodity);
        if (!group) {
            group = [];
            byCommodity.set(p.commodity, group);
        }
        group.push(p);
    }

    for (const [commodity, group] of byCommodity) {
        const inputRows: PlannedYieldInputRow[] = group.map((p) => ({
            id: p.id,
            areaM2: p.areaM2,
            plannedYieldKgPerHa: p.plannedYieldKgPerHa ?? farmYieldOf(p),
        }));
        const summary = summarizePlannedYield(inputRows);
        exclusions.plantingsMissingYieldEstimate.push(...summary.excludedPlantingIds);

        const included = new Set(summary.includedPlantingIds);
        const areaHa = group
            .filter((p) => included.has(p.id))
            .reduce((sum, p) => sum + p.areaHa, 0);

        const a = ensureAcc(acc, commodity);
        a.standingCropExpectedKg = summary.totalPlannedYieldKg;
        a.standingCropAreaHa = round3(areaHa);
        a.standingCropPlantingIds = summary.includedPlantingIds;
        a.standingCropExcludedCount = summary.excludedPlantingIds.length;
    }
}

/**
 * 2. GRAIN ON HAND — HARVESTED_PRODUCE lots converted to tonnes via their
 * OWN unit. A lot in a non-WEIGHT (or unresolvable) unit is excluded and
 * named rather than assumed to already be tonnes (the exact bug class the
 * brief calls out for `quantityOnHand`).
 */
function computeGrainOnHand(
    lots: readonly LotRow[],
    unitById: Map<string, UnitRow>,
    acc: Map<CanonicalCommodity, CommodityAcc>,
    exclusions: RawExclusions,
): void {
    for (const lot of lots) {
        const unit = unitById.get(lot.unitId);
        if (!unit || !canConvert(unit.key, TONNES_UNIT_KEY)) {
            exclusions.lotsUnresolvedUnit.push({ lotId: lot.id, unitKey: unit?.key ?? null });
            continue;
        }
        const commodity = normalizeCommodity(lot.item?.name);
        if (commodity == null) {
            exclusions.lotsUnknownCommodity.push(lot.id);
            continue;
        }
        const tonnes = convert(dec(lot.quantityOnHand), unit.key, TONNES_UNIT_KEY);
        const a = ensureAcc(acc, commodity);
        a.grainOnHandTonnes += tonnes;
        a.grainOnHandLotIds.push(lot.id);
    }
}

/**
 * 3a-bis. THE FARMER'S OWN PER-CROP FIGURE — `cashCostTotal`'s fourth term.
 *
 * A `CROP`-basis cost entry is the farm saying "this money was for this crop".
 * Before #1530 it reached nothing: `cashCostTotal` took `CostEntry` only for
 * PAYROLL, and a parcel resolved to a commodity only through a Planting — so a
 * farmer who typed a лв/дка figure for wheat had it recorded, listed on the
 * costs page, and absent from every per-commodity cost, margin and break-even
 * figure on the calculator.
 *
 * ## Why this is not filtered by category
 *
 * `computePayroll` takes PAYROLL only, and its comment gives the reason: every
 * other category is a purchase or a cash settlement of an accrual, and both
 * would double-count against consumption-based crop cost. That reasoning is
 * about costs the farm did NOT scope to a crop. A CROP-basis entry is scoped
 * by construction, and it does not double-count because it REPLACES the
 * measured use of its own kind on that crop and season rather than adding to it.
 *
 * ## What a typed figure replaces
 *
 * Owner ruling 2026-10-10: for one crop and season the typed figure wins over
 * the measured one, never both — it exists because entering consumption is too
 * heavy, so typing one is a deliberate statement that it is the better number.
 *
 * Owner request 2026-12-24 narrows it to THE SAME CATEGORY. A typed fuel bill
 * used to silence the measured fertiliser on that crop, and the crop came out
 * cheaper the more the farm recorded. `consumption-category.ts` says which kind
 * a product is; a category no product falls under replaces nothing.
 *
 * Money typed on a journal entry (`LogEntry.costAmount`) has no category, so
 * nothing says a typed cost is about the same thing and none of it is replaced.
 *
 * The returned set is that decision, as keys. `computeStockUseCost` consumes it
 * and leaves out the uses it covers. Nothing else may read it: two consumers of
 * an exclusivity set is how one of them ends up disagreeing about what was
 * excluded.
 *
 * ## It does NOT spread across land
 *
 * The other three bases answer "which land". This one answers "which crop", so
 * there is no area weighting and no `unallocatedToCrop` contribution — the
 * whole amount lands on one commodity. `assertAllocationBasis` refuses a CROP
 * entry that also carries a spatial link, so there is no land instruction here
 * to ignore.
 */
function computeTypedCropCost(
    entries: readonly {
        id: string;
        category: CostCategory;
        allocationBasis: CostAllocationBasis;
        commodityCanonical: string | null;
        amount: Prisma.Decimal | number;
        currency: string;
        seasonId: string | null;
        incurredOn: Date;
    }[],
    seasons: readonly SeasonWindow[],
    acc: Map<CanonicalCommodity, CommodityAcc>,
    exclusions: RawExclusions,
): ReadonlySet<string> {
    const superseded = new Set<string>();

    for (const row of entries) {
        if (row.allocationBasis !== 'CROP') continue;

        // Re-checked rather than trusted. The wire validator refuses an
        // unresolvable commodity, but this column is also reachable from a
        // script and from rows written before that validator existed, and the
        // cost of being wrong is money attributed to a commodity key nothing
        // prices.
        const commodity = row.commodityCanonical;
        if (commodity == null || !isCanonicalCommodity(commodity)) {
            exclusions.typedCostNoCommodity.push(row.id);
            continue;
        }

        const a = ensureAcc(acc, commodity);
        a.typedCropCost = round2(a.typedCropCost + dec(row.amount));
        a.typedCropCostCurrencies.add(row.currency);

        // The key is recorded even when several entries share it: two typed
        // figures for one crop, season and kind SUM, and together they replace
        // that use once. Treating the second as a conflict would refuse a farm
        // that split one cost across two invoices.
        for (const key of costSeasonKeys(row, seasons)) {
            superseded.add(cropSeasonKey(commodity, row.category, key));
        }
    }

    return superseded;
}

/**
 * 3a. JOURNAL MONEY — what was typed on the journal entries of each planting,
 * from `getCostRollupByPlanting`'s own rows. Reused verbatim; never re-derives
 * `costAmount`.
 *
 * Only that half of the rollup. Its stock half reaches plantings alone and
 * holds the price of the day; `computeStockUseCost` below is the one path for
 * used stock, and reading both would bill every use twice.
 */
function computeJournalCost(
    rollupRows: readonly { plantingId: string; logEntryCost: number; logEntryCurrencies: string[] }[],
    plantingInfo: Map<string, PlantingInfo>,
    acc: Map<CanonicalCommodity, CommodityAcc>,
    exclusions: RawExclusions,
): void {
    for (const row of rollupRows) {
        const commodity = plantingInfo.get(row.plantingId)?.commodity ?? null;
        if (commodity == null) {
            exclusions.plantingsUnknownCommodity.push(row.plantingId);
            continue;
        }
        const a = ensureAcc(acc, commodity);
        a.attributedCropCost = round2(a.attributedCropCost + row.logEntryCost);
        for (const c of row.logEntryCurrencies) a.attributedCropCostCurrencies.add(c);
    }
}

/**
 * 3a-ter. USED STOCK — each use on the crop it was used on, unless the farm
 * typed a figure of the same kind for that crop and season.
 *
 * What a typed figure replaced is returned by crop and kind: a cost that
 * quietly stopped counting measured use reads exactly like a farm that recorded
 * none.
 */
function computeStockUseCost(
    shares: readonly StockUseShare[],
    acc: Map<CanonicalCommodity, CommodityAcc>,
    exclusions: RawExclusions,
    /**
     * The keys a TYPED figure already covers — see `computeTypedCropCost`.
     * Required rather than optional: a caller that forgot it would count every
     * replaced use twice, and a default of "nothing is replaced" is exactly
     * the wrong direction to fail in.
     */
    supersededByTyped: ReadonlySet<string>,
): ReplacedUse[] {
    const replaced = new Map<string, ReplacedUse>();
    /** One use on two plantings of one crop is one use without a price. */
    const countedOn = new Map<CanonicalCommodity, Set<StockUseShare['use']>>();

    for (const share of shares) {
        const { commodity, use } = share;
        // No crop to charge. `summariseStockUse` still reports the money.
        if (commodity == null) continue;
        const euro = use.currency === EXCHANGE_CURRENCY;

        if (supersededByTyped.has(cropSeasonKey(commodity, use.category, seasonKeyOfUse(share)))) {
            if (share.plantingId) exclusions.consumptionSupersededByTyped.push(share.plantingId);
            if (share.amount == null || !euro) continue;
            const key = `${commodity}/${use.category}`;
            const line = replaced.get(key) ?? { commodity, category: use.category, amount: 0 };
            line.amount = round2(line.amount + share.amount);
            replaced.set(key, line);
            continue;
        }

        const a = ensureAcc(acc, commodity);
        if (share.amount == null) {
            const counted = countedOn.get(commodity) ?? new Set();
            countedOn.set(commodity, counted);
            if (counted.has(use)) continue;
            counted.add(use);
            if (use.unpricedReason === 'unitMismatch') a.unvaluedUnitMismatch += 1;
            else a.unvaluedNoUnitCost += 1;
            continue;
        }
        // A foreign amount is named and withheld, as cost-rollup does: the
        // extra currency is what makes every total built on this one refuse.
        a.attributedCropCostCurrencies.add(use.currency);
        if (!euro) continue;
        a.attributedCropCost = round2(a.attributedCropCost + share.amount);
        a.stockUseByCategory.set(
            use.category,
            round2((a.stockUseByCategory.get(use.category) ?? 0) + share.amount),
        );
    }

    return [...replaced.values()].sort(
        (x, y) => byCanonicalOrder(x.commodity, y.commodity) || x.category.localeCompare(y.category),
    );
}

/**
 * 3b. RENT — `resolveRentBasis` per lease, attributed
 * `ParcelLease.parcelId → Parcel → Planting`. A parcel with more than one
 * in-scope (known-commodity) planting splits pro-rata by area share.
 */
function computeRent(
    leases: readonly LeaseRow[],
    plantingsByParcel: Map<string, PlantingInfo[]>,
    acc: Map<CanonicalCommodity, CommodityAcc>,
    exclusions: RawExclusions,
    unallocated: UnallocatedAcc,
): void {
    for (const lease of leases) {
        const areaHa = decOrNull(lease.parcel?.areaHa);
        const rentAmount = decOrNull(lease.rentAmount);
        const leaseInput: RentBasisLease = { rentAmount, rentUnit: lease.rentUnit, rentUnitRaw: lease.rentUnitRaw };
        const basis = resolveRentBasis(leaseInput, areaHa);
        if (!basis.resolved) {
            exclusions.leasesUnresolvedRent.push({ leaseId: lease.id, reason: basis.reason });
            continue;
        }

        const candidates = plantingsByParcel.get(lease.parcelId) ?? [];
        const known = candidates.filter((p) => p.commodity != null) as (PlantingInfo & {
            commodity: CanonicalCommodity;
        })[];
        // areaHa is guaranteed non-null/positive here — `resolveRentBasis`
        // only resolves when the parcel area is a finite, positive number.
        const parcelAreaHa = areaHa as number;

        if (known.length === 0) {
            exclusions.leasesUnattributed.push(lease.id);
            // The lease is still owed. Naming it in an exclusion list said
            // so; it did not say HOW MUCH, so rent on an unplanted parcel
            // was invisible money. It goes in the same bucket a spread
            // cost's fallow share goes in — same idea, same reporting.
            //
            // Money only: produce rent is a MASS, and a kilogram in a money
            // bucket is the dimensional error `rent-basis.ts` exists to
            // prevent. Produce rent on an unattributed lease stays named in
            // `leasesUnattributed` alone.
            if (basis.kind === 'money') {
                addUnallocated(
                    unallocated,
                    round2(basis.perHa * parcelAreaHa),
                    [lease.parcelId],
                    () => parcelAreaHa,
                    basis.currency,
                );
            }
            continue;
        }

        const weights = computeAreaWeights(known.map((p) => ({ id: p.id, areaHa: p.areaHa })));

        if (basis.kind === 'money') {
            const totalForParcel = basis.perHa * parcelAreaHa;
            // Cent-exact, for the reason spelled out in `computePayroll`:
            // per-share rounding drops the remainder and the farm total ends
            // up a few cents under the rent actually owed.
            const moneyShares = allocateByWeights(totalForParcel, weights);
            for (const p of known) {
                const share = moneyShares.get(p.id) ?? 0;
                const a = ensureAcc(acc, p.commodity);
                a.rentCostMoneyAmount += share;
                // The currency the resolver RESOLVED, not one inferred here.
                a.rentCostMoneyCurrencies.add(basis.currency);
            }
        } else {
            const totalKgForParcel = basis.kgPerHa * parcelAreaHa;
            for (const p of known) {
                const share = totalKgForParcel * (weights.get(p.id) ?? 0);
                const a = ensureAcc(acc, p.commodity);
                a.rentCostProduceKg += share;
                a.produceRentLeaseIds.add(lease.id);
            }
        }
    }
}

/**
 * The land a spread cost can reach, assembled once and read per entry.
 *
 * Every field is an in-memory map built from reads already made. The
 * allocator does no I/O of its own — a read per parcel or per entry is
 * exactly what the D1 guardrail bans, and the two batched `findMany`s in
 * `loadTenantRows` are the remedy it prescribes.
 */
interface AllocationLand {
    /** Every live parcel of the tenant, in a stable order. */
    parcels: ParcelInfo[];
    parcelById: Map<string, ParcelInfo>;
    /** Known-commodity plantings standing on each parcel, in scope. */
    knownPlantingsByParcel: Map<string, PlantingInfo[]>;
    /** `PARCEL_SUBSET` entry id → the parcels chosen on it. */
    subsetByEntry: Map<string, string[]>;
}

/**
 * Spread one cost across PARCELS, then carry each parcel's share onward.
 *
 * Extracted from `computePayroll`'s HOLDING / PARCEL_SUBSET arm so the TARGET
 * arm can reuse it for the one case where it currently attributes NOTHING —
 * an unlinked row on a farm with no plantings. Two copies of this would be two
 * answers about where a cost landed, and only one of them conserves.
 *
 * Per parcel: the plantings on it if it has any, else the parcel's own
 * `cropType` (owner ruling 2026-10-09, #1512). A parcel that resolves to
 * neither keeps its share in `unallocatedToCrop` — idle land is reported,
 * never redistributed onto the cropped parcels, because that would make
 * fallow land free and make the remaining crop look MORE expensive the more
 * land is left idle.
 */
function spreadAcrossLand(
    row: CostEntryRow,
    amount: number,
    parcels: readonly ParcelInfo[],
    plantingInfo: Map<string, PlantingInfo>,
    acc: Map<CanonicalCommodity, CommodityAcc>,
    land: AllocationLand,
    unallocated: UnallocatedAcc,
): void {
    const spread = spreadOverParcels(amount, parcels, land.knownPlantingsByParcel);
    for (const [plantingId, share] of spread.byTarget) {
        const info = plantingInfo.get(plantingId);
        if (info?.commodity == null) continue; // targets are known-commodity by construction.
        const a = ensureAcc(acc, info.commodity);
        a.payrollCost += share;
        a.payrollCostCurrencies.add(row.currency);
        a.payrollAllocated = true;
    }
    // A parcel with no planting still names a crop — its own
    // `Parcel.cropType` — so its share is attributable after all.
    //
    // Owner ruling 2026-10-09 (#1512): per parcel, the plantings on it
    // if it has any, else the parcel itself. PER PARCEL and not per
    // farm, because a farm-level fallback would count a parcel that has
    // both a planting and an `areaHa` twice. The loop above has already
    // taken every parcel WITH a planting, so these are exactly the
    // parcels the plantings could not speak for.
    //
    // This is what makes a spread attributable on a real farm. Measured
    // on production: 1 CropType, 1 CropPlan, 1 Planting, all sample
    // data, against 4 live parcels carrying 1386.8 дка of crop — so
    // before this, 100% of a HOLDING spread landed in
    // `unallocatedToCrop` and every per-commodity cost read zero.
    //
    // `payrollAllocated` is set for the same reason the planting branch
    // sets it: the share was computed from an area weight, not read off
    // a direct link, and the calculator must keep reading it as
    // ALLOCATED rather than EXACT.
    const unattributableIds: string[] = [];
    let unattributableAmount = 0;
    for (const parcelId of spread.unallocatedParcelIds) {
        const share = spread.unallocatedByParcel.get(parcelId) ?? 0;
        const commodity = land.parcelById.get(parcelId)?.commodity ?? null;
        if (commodity == null) {
            // No planting AND no resolvable crop — genuinely idle land,
            // or a `cropType` outside the market vocabulary (`Grass`).
            // Reported, never redistributed: pushing it onto the cropped
            // parcels would make fallow land free and make the remaining
            // crop look more expensive the more land is left idle.
            unattributableIds.push(parcelId);
            unattributableAmount += share;
            continue;
        }
        const a = ensureAcc(acc, commodity);
        a.payrollCost += share;
        a.payrollCostCurrencies.add(row.currency);
        a.payrollAllocated = true;
    }
    addUnallocated(
        unallocated,
        // Summed from the same cent-exact per-parcel shares the loop
        // read, so this cannot disagree with what was attributed above.
        // `spread.unallocatedAmount` is the pre-fallback total and is
        // deliberately NOT used here — it would report money that has
        // just been charged to a crop as unattributable as well.
        round2(unattributableAmount),
        unattributableIds,
        (id) => land.parcelById.get(id)?.areaHa ?? 0,
        row.currency,
    );
}

/**
 * 3c/6. PAYROLL — attributed, or spread across land the farmer chose.
 *
 * TARGET (the default, and every row written before `allocationBasis`
 * existed) keeps its code path wherever that path produced a figure: direct
 * `plantingId`/`seasonId` links attribute straight through, and an unlinked
 * row allocates pro-rata by area share across the plantings in scope. Not
 * "equivalent to" the old behaviour — the same code, so an existing row
 * cannot move by a cent.
 *
 * The one case that CHANGED is the one that produced nothing: an unlinked
 * row with NO plantings in scope used to be reported unattributable, and now
 * falls back to the parcels' own crops via `spreadAcrossLand`. A farm with
 * plantings never reaches it, which is what preserves the invariant above.
 * A SEASON-SCOPED row still reports unattributable — `Parcel.cropType` has
 * no year, so attributing one would charge a past season's cost to today's
 * crop.
 *
 * HOLDING and PARCEL_SUBSET spread over PARCELS and carry each parcel's
 * share onward to the plantings on it (`spreadOverParcels`). A parcel with
 * no in-scope known-commodity planting then falls back to its OWN
 * `Parcel.cropType` (owner ruling 2026-10-09, #1512 — per parcel, plantings
 * if any, else the parcel), and only a parcel that resolves to neither keeps
 * its share in `unallocatedToCrop`. Idle land is still never redistributed
 * onto the cropped parcels.
 *
 * That fallback is not a nicety: production carries 1 CropType, 1 CropPlan
 * and 1 Planting, all sample data, against 4 live parcels holding 1386.8 дка
 * of crop. Without it every spread on a real farm was 100% unattributable.
 *
 * A CROP-basis row is skipped: `computeTypedCropCost` already put the whole
 * amount on the crop the farmer named (#1530). The basis names a crop and no
 * land, so it used to fall through to the unlinked TARGET arm here and one
 * salary typed for wheat was counted in both slices.
 *
 * `payrollAllocated` marks any commodity that received an allocated (not
 * directly linked) share, whichever basis produced it — the calculator
 * reads it through the shared uncertainty vocabulary, so a spread cost
 * reads as ALLOCATED exactly as a pro-rata payroll share always has.
 */
function computePayroll(
    rows: readonly CostEntryRow[],
    plantingInfo: Map<string, PlantingInfo>,
    plantingsBySeason: Map<string | null, PlantingInfo[]>,
    allKnownPlantings: PlantingInfo[],
    acc: Map<CanonicalCommodity, CommodityAcc>,
    exclusions: RawExclusions,
    land: AllocationLand,
    unallocated: UnallocatedAcc,
): void {
    for (const row of rows) {
        // Owned by `computeTypedCropCost`, whose check is the exact complement.
        if (row.allocationBasis === 'CROP') continue;

        const amount = dec(row.amount);

        if (row.allocationBasis === 'HOLDING' || row.allocationBasis === 'PARCEL_SUBSET') {
            const parcels =
                row.allocationBasis === 'HOLDING'
                    ? land.parcels
                    : (land.subsetByEntry.get(row.id) ?? [])
                          .map((id) => land.parcelById.get(id))
                          .filter((p): p is ParcelInfo => p != null);

            // No land to spread over — every chosen parcel deleted, or a
            // tenant with no parcels at all. Reported as unattributable
            // rather than allocated to nothing, which would drop the cost.
            if (parcels.length === 0) {
                exclusions.payrollUnattributable.push(row.id);
                continue;
            }

            spreadAcrossLand(row, amount, parcels, plantingInfo, acc, land, unallocated);
            continue;
        }

        if (row.plantingId) {
            const info = plantingInfo.get(row.plantingId);
            if (!info || info.commodity == null) {
                exclusions.plantingsUnknownCommodity.push(row.plantingId);
                exclusions.payrollUnattributable.push(row.id);
                continue;
            }
            const a = ensureAcc(acc, info.commodity);
            a.payrollCost += amount;
            a.payrollCostCurrencies.add(row.currency);
            continue;
        }

        const targets = (row.seasonId != null ? plantingsBySeason.get(row.seasonId) : allKnownPlantings) ?? [];
        if (targets.length === 0) {
            // No plantings to spread across — but the farm's PARCELS still name
            // crops, so the cost is attributable after all. Same per-parcel rule
            // the spread arm uses (#1512): plantings if any, else the parcel.
            //
            // This is the arm the owner's farm actually takes. All four of its
            // live cost entries are TARGET with no link, and it has no real
            // plantings (1 CropType / 1 CropPlan / 1 Planting, all sample), so
            // #1541 — which only reached the HOLDING / PARCEL_SUBSET arm — left
            // every one of them unattributable. Measured before assuming:
            // `ParcelInfo.commodity` is populated and `targets` is empty.
            //
            // TWO guards, and each one is the difference between a figure and a
            // fabrication:
            //
            //   · `row.seasonId == null` — a SEASON-SCOPED row is never parcel
            //     attributed. `Parcel.cropType` is the crop standing there NOW,
            //     with no year on it, so charging a 2025 cost to today's crop
            //     would be inventing the association. `ParcelCropSeason`
            //     (parcelId, year, cropType) is the right basis for that and is
            //     not used here because I cannot confirm it holds any rows —
            //     see #1530.
            //
            //   · at least one parcel must resolve to a commodity. Without this
            //     the fallback would move a case that currently reports through
            //     `payrollUnattributable` into `unallocatedToCrop` — a different
            //     channel saying a different thing — while attributing nothing.
            //
            // The TARGET invariant above still holds: a farm WITH plantings has
            // a non-empty `targets` and never reaches this branch, so no
            // existing row moves by a cent.
            if (row.seasonId == null && land.parcels.some((p) => p.commodity != null)) {
                spreadAcrossLand(row, amount, land.parcels, plantingInfo, acc, land, unallocated);
                continue;
            }
            exclusions.payrollUnattributable.push(row.id);
            continue;
        }

        const weights = computeAreaWeights(targets.map((p) => ({ id: p.id, areaHa: p.areaHa })));
        // Cent-exact shares. `amount * weight` per target rounds independently
        // and loses the remainder — 100.00 over three plantings used to reach
        // the farm total as 99.99. `allocateByWeights` settles the odd cents
        // deterministically so a redistribution never changes the amount.
        const shares = allocateByWeights(amount, weights);
        for (const p of targets) {
            if (p.commodity == null) continue; // filtered into `targets` only when known — defensive.
            const share = shares.get(p.id) ?? 0;
            const a = ensureAcc(acc, p.commodity);
            a.payrollCost += share;
            a.payrollCostCurrencies.add(row.currency);
            a.payrollAllocated = true;
        }
    }
}

/**
 * 3d. CASH-OUT — every cost entry, grouped by the currency it was
 * recorded in.
 *
 * Reported BESIDE the cost side, never inside it. `COST_METRICS.
 * GRAIN_CASH_OUT` carries the full reasoning; the short version is that
 * crop cost is CONSUMPTION-based and rent cost is a lease-terms ACCRUAL,
 * so a FERTILIZER purchase or a RENT payment folded into either would
 * bill the same money twice.
 *
 * Grouped rather than summed because this repo has no FX table. A farm
 * holding entries in BGN and EUR gets two figures, not one blended number
 * that reconciles against nothing. The array is sorted by currency so the
 * output is deterministic.
 */
function computeCashOut(rows: readonly CostEntryRow[]): GrainCashOutLine[] {
    const byCurrency = new Map<string, { amount: number; categories: Set<string> }>();
    for (const row of rows) {
        /*
         * A CANONICAL key, and it does two jobs that arrived as two PRs.
         *
         * ## It stops a crash — #2547
         *
         * `CostEntry.currency` is nullable. A null key reached
         * `a.currency.localeCompare(b.currency)` below and threw a TypeError —
         * and `computeCashOut` runs inside `buildCalculatorPayload`, so the
         * throw does not cost one missing section: `/grain/calculator` answers
         * 500 and the phone shows its failure state for EVERY crop on the
         * farm. No production row has been null yet, which is the only reason
         * nobody has seen it. `canonicalCostCurrency` never returns null, so
         * the comparator cannot be reached with one.
         *
         * EUR for a blank rather than a placeholder, by the owner ruling of
         * 2026-10-26 (EUR-only): on a farm that can only record euro, a
         * missing currency is a missing LABEL, not an unknown unit — the same
         * reading `normaliseCostToEur` already gives a blank code.
         *
         * ## It folds the spellings — #2546
         *
         * `'EUR'` / `'EURO'` / `'BGN'` stop becoming three cash-out lines for
         * one currency, which is the farm-visible half: the owner's own farm
         * records all three.
         *
         * #2547 deliberately did NOT do this, and its reasoning is the rule
         * that has since governed three changes: collapsing `'BGN'` here would
         * relabel a lev amount as euro without dividing it by the peg,
         * overstating it by 1.95583x — so the LABEL and the AMOUNT move
         * together or neither moves.
         *
         * #2546 moved both (fold BGN here, convert at the read site, one
         * commit). #2793 moved both BACK: `canonicalCostCurrency` no longer
         * folds BGN and `normaliseCostToEur` no longer converts it, so a lev
         * row keeps its code and its figure and is withheld from the euro
         * total. The rule held through the removal exactly as it held through
         * the addition, which is the point of stating it as an invariant
         * rather than as a note about one direction.
         *
         * A genuinely foreign code is still left as stored and still gets its
         * own bucket, unconverted, because there is no rate to use.
         */
        const key = canonicalCostCurrency(row.currency);
        let bucket = byCurrency.get(key);
        if (!bucket) {
            bucket = { amount: 0, categories: new Set<string>() };
            byCurrency.set(key, bucket);
        }
        bucket.amount += dec(row.amount);
        bucket.categories.add(row.category);
    }
    return [...byCurrency.entries()]
        .map(([currency, b]) => ({
            currency,
            amount: round2(b.amount),
            categories: [...b.categories].sort(),
        }))
        .sort((a, b) => a.currency.localeCompare(b.currency));
}

/**
 * 3e. THE IMPUTED RATE — what a hectare of this farm's land rents for,
 * observed from the farm's OWN money leases.
 *
 * Area-weighted, so a 60-hectare lease counts for more than a 2-hectare
 * one; a plain mean would let one small odd contract set the price of the
 * whole holding. Produce leases are skipped: converting кг/дка to money
 * needs a grain price, and pricing land at whatever wheat happens to cost
 * this week would make the opportunity cost of a field move with the
 * market rather than with the land.
 *
 * Null — never a default rate, never zero — when the farm has no resolved
 * money lease. An invented benchmark would be a figure the operator never
 * authored and would rightly dispute; a zero would say owned land is free,
 * which is the defect the charge exists to fix.
 */
function computeImputedLandRate(leases: readonly LeaseRow[]): number | null {
    let weightedTotal = 0;
    let totalArea = 0;
    for (const lease of leases) {
        const areaHa = decOrNull(lease.parcel?.areaHa);
        const basis = resolveRentBasis(
            {
                rentAmount: decOrNull(lease.rentAmount),
                rentUnit: lease.rentUnit,
                rentUnitRaw: lease.rentUnitRaw,
            },
            areaHa,
        );
        if (!basis.resolved || basis.kind !== 'money') continue;
        // `resolveRentBasis` only resolves on a finite, positive area.
        const a = areaHa as number;
        weightedTotal += basis.perHa * a;
        totalArea += a;
    }
    return totalArea > 0 ? weightedTotal / totalArea : null;
}

/**
 * The OWNED land under each commodity — the imputed charge's denominator.
 *
 * Owned means "live parcel with no active lease", derived by subtracting
 * the active-lease parcel set this module already loaded rather than by
 * asking the database a fourth time with a fourth copy of the
 * active-lease predicate (`rent-roll.ts` and `ParcelRepository` hold the
 * other two; a fourth would be the one that drifts).
 *
 * Leased land is excluded because it already carries real rent in
 * `rentCostMoneyAmount`; imputing on top would bill the same hectare
 * twice. A planting with no parcel is excluded because there is no land
 * to say anything about.
 *
 * The PLANTING's own area is the measure, not the parcel's: this figure
 * prices the land a crop occupies, and a half-planted parcel should carry
 * half the charge.
 */
function computeOwnedArea(
    plantings: readonly PlantingInfo[],
    ownedParcelIds: ReadonlySet<string>,
    acc: Map<CanonicalCommodity, CommodityAcc>,
): void {
    for (const p of plantings) {
        if (p.commodity == null || p.parcelId == null) continue;
        if (!ownedParcelIds.has(p.parcelId)) continue;
        ensureAcc(acc, p.commodity).ownedAreaHa += p.areaHa > 0 ? p.areaHa : 0;
    }
}

/**
 * Finalize one commodity's accumulator into its DTO row — values the
 * priced quantities, resolves `netAssetPosition` / `netWorth`, and names
 * unpriced produce rent.
 */
function finalizeRow(
    commodity: CanonicalCommodity,
    a: CommodityAcc,
    reference: { pricePerTonne: number; currency: string; observedAt: string; source: string } | null,
    exclusions: RawExclusions,
    imputedPerHa: number | null,
    /** Expected subsidies on the crop's land, EUR. */
    supportEur: number,
): CommodityNetWorthRow {
    /*
     * THE PRICE IS NORMALISED TO EURO HERE, for the same reason the cost rows
     * are at the read site below — and canonicalising only the LABEL is the
     * bug this replaces.
     *
     * The currency comparison further down used to read a RAW `priceCurrency`,
     * so a лв price against лв costs matched and the figure was coherent in
     * lev. Once the costs arrived canonicalised to EUR, comparing against a
     * canonical price label made that same farm MATCH again — while
     * `standingCropValue`, `grainOnHandValue` and `rentCostProduceValue` were
     * still computed from a lev `pricePerTonne`. Net worth then subtracted
     * euro costs from a lev crop value and reported the result as euro,
     * overstating the crop side by the 1.95583 peg. The comparison had been
     * the only thing preventing that blend, and relabelling removed it.
     *
     * So the AMOUNT moves with the label — the invariant stated at the cost
     * read site above. #2793 removed the lev half of BOTH: nothing folds a
     * `BGN` label here and nothing converts a `BGN` amount, so an all-lev farm
     * is coherent in lev again, exactly as it was before #2546. Normalising
     * the euro SPELLINGS is untouched and is what this block is now for.
     *
     * A genuinely FOREIGN price keeps its RAW amount and its own code,
     * deliberately. There is no FX table in this product, so a dollar price
     * cannot be converted — and the existing comparison then refuses with a
     * currency reason, which is the honest answer. Nulling `pricePerTonne`
     * instead would push it down the `commoditiesWithNoPrice` path and tell
     * the farmer there is no price for a crop that has one.
     */
    const priceNormalised = normaliseCostToEur(
        reference?.pricePerTonne ?? null,
        reference?.currency ?? null,
    );
    const pricePerTonne =
        priceNormalised.refusal === 'FOREIGN'
            ? (reference?.pricePerTonne ?? null)
            : priceNormalised.eur;
    const priceCurrency = reference ? canonicalCostCurrency(reference.currency) : null;

    // DEDUPED, because one entry can be pushed twice — a cost linked to a
    // planting with an unknown commodity lands in `plantingsUnknownCommodity`
    // AND here. `finalizeRow` runs BEFORE the de-duplication pass at the end
    // of the usecase, so counting the raw array would double some entries.
    // Only `> 0` is load-bearing downstream, but a count that can double is a
    // count somebody will eventually print.
    const unattributedCostEntries = new Set(exclusions.payrollUnattributable).size;

    if (pricePerTonne == null) {
        exclusions.commoditiesWithNoPrice.push(commodity);
    }

    const standingCropValue =
        pricePerTonne != null ? round2((a.standingCropExpectedKg / KG_PER_TONNE) * pricePerTonne) : null;
    const grainOnHandValue = pricePerTonne != null ? round2(a.grainOnHandTonnes * pricePerTonne) : null;

    // Income (owner, 2026-12-29), with an expected yield or before it. In euro:
    // beside a foreign price, or none, there is nothing it could be added to.
    const supportValue = priceCurrency === EXCHANGE_CURRENCY ? supportEur : 0;

    let rentCostProduceValue: number | null = 0;
    if (a.rentCostProduceKg > 0) {
        if (pricePerTonne != null) {
            rentCostProduceValue = round2((a.rentCostProduceKg / KG_PER_TONNE) * pricePerTonne);
        } else {
            rentCostProduceValue = null;
            exclusions.leasesProduceRentUnpriced.push(...a.produceRentLeaseIds);
        }
    }

    // FOUR terms since #1530. The fourth is the farmer's own per-crop figure,
    // and it does not double-count: `computeTypedCropCost` returns the (crop,
    // kind, season) keys it covers and `computeStockUseCost` leaves those uses
    // out, so one kind of input is either measured or typed, never both.
    const cashCostTotal = round2(
        a.attributedCropCost + a.rentCostMoneyAmount + a.payrollCost + a.typedCropCost,
    );

    // BESIDE cashCostTotal, never inside it — see the field's docblock and
    // COST_METRICS.IMPUTED_LAND_CHARGE. No owned land under this crop is a
    // real zero; owned land with no observed rate is a refusal.
    const imputedLandChargeAreaHa = round3(a.ownedAreaHa);
    const imputedLandCharge =
        imputedLandChargeAreaHa <= 0
            ? 0
            : imputedPerHa != null
              ? round2(imputedPerHa * imputedLandChargeAreaHa)
              : null;
    const imputedLandChargeRefusalCode: ImputedLandChargeRefusalCode | null =
        imputedLandCharge == null ? 'NO_OBSERVED_RENT_RATE' : null;
    const cashCostCurrencies = new Set<string>([
        ...a.attributedCropCostCurrencies,
        ...a.payrollCostCurrencies,
        // Included, or a farm whose ONLY non-BGN cost is a typed one reads as
        // single-currency and gets a confident blended total.
        ...a.typedCropCostCurrencies,
        // The currencies the rent actually resolved to. Was
        // `rentCostMoneyAmount > 0 ? [UNKNOWN_RENT_CURRENCY] : []` —
        // unconditional on the unit, so a farm with any cash rent read as
        // mixed-currency and `Калкулатор` withheld its cost and margin per
        // дка. The set is normally `{EUR}` and empty when there is no money
        // rent, so it no longer widens `cashCostCurrencies` at all.
        ...a.rentCostMoneyCurrencies,
    ]);
    const cashCostCurrencyMixed =
        cashCostCurrencies.size > 1;

    const netAssetPosition =
        pricePerTonne != null
            ? round2((standingCropValue ?? 0) + (grainOnHandValue ?? 0) + supportValue - (rentCostProduceValue ?? 0))
            : null;

    let netWorth: number | null = null;
    let netWorthUnavailableReason: string | null = null;
    // The CODE is what the client translates; the sentence is the fallback
    // for a client that does not recognise the code. Both are set on every
    // refusal branch — see NET_WORTH_REFUSAL_CODES.
    let netWorthUnavailableCode: NetWorthRefusalCode | null = null;
    let netWorthUnavailableParams: Record<string, string> | null = null;
    if (pricePerTonne == null) {
        netWorthUnavailableCode = 'NO_MARKET_PRICE';
        netWorthUnavailableParams = { commodity };
        netWorthUnavailableReason = `No market price is available for ${commodity}.`;
    } else if (cashCostCurrencyMixed) {
        netWorthUnavailableCode = 'MIXED_COST_CURRENCY';
        netWorthUnavailableReason =
            'Cash costs were recorded in more than one currency; blending them into net worth would misstate the total.';
    } else if (cashCostCurrencies.size === 0) {
        // No currency recorded ANYWHERE on the cost side. That is two
        // situations wearing one shape, and both subtract:
        //
        //   • there is genuinely no cost — cashCostTotal is 0, and
        //     subtracting 0 is the right answer;
        //   • there IS cost, entered through the journal, which never
        //     writes `costCurrency` (the column is nullable, the modal
        //     declares the field and does not send it — see the docblock
        //     on /grain/costs). `addCurrency` in cost-rollup skips nulls,
        //     so a real magnitude arrives with an empty currency set.
        //
        // This branch used to return `netAssetPosition` unchanged, which
        // silently DROPPED the second case's cost from net worth. It was
        // invisible from in here — the figure is internally consistent —
        // and only showed up once /grain/calculator rendered cashCostTotal
        // beside it: a hero of 25,000 next to a table row reading cost
        // 4,000, net worth 25,000.
        //
        // Subtracting treats an unlabelled magnitude as the tenant's
        // display currency, which is the assumption the product already
        // makes wherever it PRINTS these numbers (/grain/costs renders
        // every cost under `Tenant.currencySymbol` regardless of
        // `costCurrency`). The refusals that guard real ambiguity are
        // untouched: mixed currencies, an unknown rent currency, and a
        // cost currency that disagrees with the price currency all still
        // withhold the figure above and below this branch.
        netWorth = round2((netAssetPosition ?? 0) - cashCostTotal);
    } else {
        const onlyCurrency = [...cashCostCurrencies][0];
        if (onlyCurrency === UNKNOWN_RENT_CURRENCY) {
            netWorthUnavailableCode = 'RENT_CURRENCY_UNRECORDED';
            netWorthUnavailableReason =
                'Rent cost currency is not recorded on the lease (ParcelLease has no currency column); it cannot be combined with market-priced assets without inventing one.';
        } else if (onlyCurrency !== canonicalCostCurrency(priceCurrency)) {
            // BOTH sides canonicalised, or this check breaks the farms it is
            // meant to serve. The question it asks is "are these two figures
            // ADDABLE", and `'EUR'` vs `'EURO'` is a spelling rather than a
            // currency — so a farm whose costs read `'EURO'` and whose price
            // reads `'EUR'` must still compute. Comparing a canonical cost
            // currency against a RAW price currency would refuse exactly that
            // farm, turning one refusal (mixed) into another (mismatch) and
            // looking like the fix had done nothing.
            //
            // This used to be argued from the PEG — lev and euro were addable,
            // so a BGN price against BGN costs had to compute. #2793 removed
            // the peg, and the two sides moved together: neither the label nor
            // the amount is folded now, so an all-BGN farm matches ITSELF here
            // and is coherent in lev rather than addable to euro. The
            // canonicalise-both rule survives on the spellings alone.
            netWorthUnavailableCode = 'COST_PRICE_CURRENCY_MISMATCH';
            netWorthUnavailableParams = {
                costCurrency: onlyCurrency,
                priceCurrency: priceCurrency ?? '',
            };
            netWorthUnavailableReason = `Cost currency (${onlyCurrency}) does not match the market price currency (${priceCurrency}); no currency conversion is performed.`;
        } else {
            netWorth = round2((netAssetPosition ?? 0) - cashCostTotal);
        }
    }

    return {
        commodity,
        pricePerTonne,
        priceCurrency,
        priceObservedAt: reference?.observedAt ?? null,
        priceSource: reference?.source ?? null,

        standingCropAreaHa: a.standingCropAreaHa,
        occupiedAreaHa: round3(a.occupiedAreaHa),
        standingCropExpectedKg: a.standingCropExpectedKg,
        standingCropPlantingIds: a.standingCropPlantingIds,
        farmYieldKgPerDca: a.farmYieldKgPerHa == null ? null : round2(dcaToHa(a.farmYieldKgPerHa)),
        standingCropValue,

        grainOnHandTonnes: round3(a.grainOnHandTonnes),
        grainOnHandLotIds: a.grainOnHandLotIds,
        grainOnHandValue,
        supportValue,

        attributedCropCost: a.attributedCropCost,
        attributedCropCostCurrencies: [...a.attributedCropCostCurrencies].sort(),
        attributedCropCostCurrencyMixed: a.attributedCropCostCurrencies.size > 1,
        stockUseByCategory: categoryAmounts(a.stockUseByCategory),

        typedCropCost: round2(a.typedCropCost),
        typedCropCostCurrencies: [...a.typedCropCostCurrencies].sort(),

        rentCostMoneyAmount: round2(a.rentCostMoneyAmount),
        rentCostProduceKg: round2(a.rentCostProduceKg),
        rentCostProduceValue,

        payrollCost: round2(a.payrollCost),
        payrollCostCurrencies: [...a.payrollCostCurrencies].sort(),
        payrollCostCurrencyMixed: a.payrollCostCurrencies.size > 1,
        payrollAllocated: a.payrollAllocated,

        cashCostTotal,
        cashCostCurrencies: [...cashCostCurrencies].sort(),
        cashCostCurrencyMixed,

        imputedLandCharge,
        imputedLandChargeAreaHa,
        imputedLandChargePerHa: imputedPerHa,
        imputedLandChargeRefusalCode,

        // Carried beside the cost they qualify: cashCostTotal above is a
        // floor whenever either of these is non-zero.
        unvaluedNoUnitCost: a.unvaluedNoUnitCost,
        unvaluedUnitMismatch: a.unvaluedUnitMismatch,
        unattributedCostEntries,

        netAssetPosition,
        netWorth,
        // Only terms that share the standing crop's own area. netWorth is
        // NOT among them: it carries grainOnHandValue, which has no area at
        // all, and farm-wide overhead.
        perArea: computePerArea({
            standingCropAreaHa: a.standingCropAreaHa,
            // The cost rate's own denominator (#1512). A parcel growing this
            // crop with no yield estimate still costs money and still occupies
            // land, so the cost side cannot honestly divide by the
            // yield-covered area.
            occupiedAreaHa: a.occupiedAreaHa,
            standingCropValue,
            supportValue,
            attributableCost: cashCostTotal,
            // The cost rate's UNIT, and it cannot be `priceCurrency`:
            // `cashCostTotal` is a magnitude sum taken across whatever the rows
            // carried, and its own docblock says never to assume it shares a
            // currency with the market price. #1606 shipped the rate with no
            // currency at all; this is the same set net worth decides on, handed
            // to the figure that needs it.
            costCurrencies: [...cashCostCurrencies],
            // Read only to decide whether the cost may be SUBTRACTED from the
            // value (#2259). Net worth already refuses a single cost currency
            // that disagrees with the price currency — `COST_PRICE_CURRENCY_MISMATCH`
            // above — and the per-decare margin was the one figure that did not.
            priceCurrency,
            standingCropExcludedCount: a.standingCropExcludedCount,
            unvaluedNoUnitCost: a.unvaluedNoUnitCost,
            unvaluedUnitMismatch: a.unvaluedUnitMismatch,
            unattributedCostEntries,
            payrollAllocated: a.payrollAllocated,
        }),
        breakEven: computeBreakEven({
            standingCropExpectedKg: a.standingCropExpectedKg,
            attributableCost: cashCostTotal,
            pricePerTonne,
            priceCurrency,
            standingCropExcludedCount: a.standingCropExcludedCount,
            unvaluedNoUnitCost: a.unvaluedNoUnitCost,
            unvaluedUnitMismatch: a.unvaluedUnitMismatch,
            unattributedCostEntries,
            payrollAllocated: a.payrollAllocated,
        }),
        netWorthUnavailableReason,
        netWorthUnavailableCode,
        netWorthUnavailableParams,
    };
}

/** All BOUNDED, batched reads this usecase owns — one `runInTenantContext`
 *  transaction, no read inside a loop (query-shape guardrail D1/D2). */
async function loadTenantRows(db: PrismaTx, ctx: RequestContext, seasonId: string | undefined) {
    const plantingRows = await db.planting.findMany({
        where: {
            tenantId: ctx.tenantId,
            deletedAt: null,
            ...(seasonId ? { cropPlan: { is: { seasonId } } } : {}),
        },
        select: {
            id: true,
            areaM2: true,
            plannedYieldKgPerHa: true,
            parcelId: true,
            isSampleData: true,
            // `parcel.name` and `cropType.name` are for the EXCLUSION LABEL,
            // not the arithmetic. Widening a select that already runs costs
            // two columns; a second query per excluded planting would trip
            // D1 and read once per bullet point.
            parcel: { select: { name: true } },
            cropPlan: {
                select: {
                    seasonId: true,
                    cropType: { select: { commodityCanonical: true, name: true } },
                },
            },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PLANTING_TAKE + 1,
    });
    const plantingsTruncated = plantingRows.length > PLANTING_TAKE;
    const allPlantings = plantingsTruncated ? plantingRows.slice(0, PLANTING_TAKE) : plantingRows;

    // Grain on hand is a POINT-IN-TIME stock read, not season-scoped —
    // there is no season concept on InventoryLot.
    const lotRows = await db.inventoryLot.findMany({
        where: { tenantId: ctx.tenantId, deletedAt: null, item: { is: { category: 'HARVESTED_PRODUCE' } } },
        select: { id: true, quantityOnHand: true, unitId: true, isSampleData: true, item: { select: { name: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: LOT_TAKE + 1,
    });
    const lotsTruncated = lotRows.length > LOT_TAKE;
    const allLots = lotsTruncated ? lotRows.slice(0, LOT_TAKE) : lotRows;

    // ONE batched Unit lookup for every distinct unit the lots use — never
    // a read per lot.
    const unitIds = [...new Set(allLots.map((l) => l.unitId))];
    const units = unitIds.length
        ? await db.unit.findMany({ where: { id: { in: unitIds } }, select: { id: true, key: true }, take: UNIT_TAKE })
        : [];

    // Active leases only (mirrors rent-roll.ts): not yet ended.
    const leaseRows = await db.parcelLease.findMany({
        where: {
            tenantId: ctx.tenantId,
            deletedAt: null,
            OR: [{ endDate: null }, { endDate: { gte: new Date() } }],
            parcel: { deletedAt: null },
        },
        select: {
            id: true,
            parcelId: true,
            rentAmount: true,
            rentUnit: true,
            rentUnitRaw: true,
            lessorName: true,
            parcel: { select: { areaHa: true, name: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: LEASE_TAKE + 1,
    });
    const leasesTruncated = leaseRows.length > LEASE_TAKE;
    const leases = leasesTruncated ? leaseRows.slice(0, LEASE_TAKE) : leaseRows;

    // Every live parcel — the denominator for a HOLDING spread.
    //
    // This one cannot be folded into a read that already runs, and that is
    // the point of the fallow decision: the planting read yields only
    // PLANTED parcels by construction and the lease read only LEASED ones,
    // so the parcels that are neither — precisely the ones a spread must
    // reach for idle land not to look free — appear in neither. Geometry
    // is not selected; the tenantId-leading index serves the scan.
    const parcelRows = await db.parcel.findMany({
        where: { tenantId: ctx.tenantId, deletedAt: null },
        // `cropType` is what a parcel with no planting is attributed through —
        // see `ParcelInfo.commodity`. A string column on a row already being
        // read, so it costs nothing beyond the bytes.
        select: { id: true, areaHa: true, cropType: true, isSampleData: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PARCEL_TAKE + 1,
    });
    const parcelsTruncated = parcelRows.length > PARCEL_TAKE;
    const allParcels = parcelsTruncated ? parcelRows.slice(0, PARCEL_TAKE) : parcelRows;

    // The sample farm is for a farm with nothing of its own (#4082). Once there
    // is own land, a sample field beside it was one sum with it: the owner read
    // a sample harvest as the net worth of their wheat.
    const hasOwnLand = [...allParcels, ...allPlantings].some((row) => !row.isSampleData);
    const own = <T extends { isSampleData: boolean }>(rows: T[]): T[] =>
        hasOwnLand ? rows.filter((row) => !row.isSampleData) : rows;
    const [plantings, lots, parcels] = [own(allPlantings), own(allLots), own(allParcels)];

    // Cost entries — the /grain/costs register, and the SOLE source of
    // payroll since it replaced the separate PayrollExpense surface.
    //
    // One read serves two different figures, which is why it is not
    // filtered by category here:
    //   • PAYROLL rows feed the COST side, through the same
    //     `computePayroll` allocation they always did (a CostEntry row has
    //     the identical shape, so the allocator is untouched).
    //   • CROP-basis rows of ANY category, PAYROLL included, feed it through
    //     `computeTypedCropCost` instead — each row reaches exactly one.
    //   • EVERY row feeds CASH-OUT, reported per currency beside the cost
    //     side and never inside it — see COST_METRICS.GRAIN_CASH_OUT for
    //     why folding purchases into consumption-based crop cost would
    //     bill the same sack of fertiliser twice.
    //
    // Scoped to the season directly OR via one of this season's plantings,
    // both bounded by the id set already loaded above.
    const plantingIds = plantings.map((p) => p.id);
    const costEntryRows = await db.costEntry.findMany({
        where: {
            tenantId: ctx.tenantId,
            deletedAt: null,
            ...(seasonId
                ? { OR: [{ seasonId }, ...(plantingIds.length ? [{ plantingId: { in: plantingIds } }] : [])] }
                : {}),
        },
        select: {
            id: true,
            category: true,
            amount: true,
            currency: true,
            plantingId: true,
            seasonId: true,
            // Three columns on a query that already runs — the basis and the
            // commodity are read for every in-scope row, so neither is ever
            // worth a second read.
            allocationBasis: true,
            commodityCanonical: true,
            supplier: true,
            description: true,
            incurredOn: true,
        },
        orderBy: [{ incurredOn: 'desc' }, { id: 'desc' }],
        take: PAYROLL_TAKE + 1,
    });
    const costEntriesTruncated = costEntryRows.length > PAYROLL_TAKE;
    const costEntriesRaw = costEntriesTruncated
        ? costEntryRows.slice(0, PAYROLL_TAKE)
        : costEntryRows;

    /*
     * NORMALISE TO EURO ONCE, HERE — completing #2397 in the module it missed.
     *
     * `cost-rollup.ts` has converted amounts through `normaliseCostToEur`
     * since it was written and collapses non-foreign codes to EUR with its
     * private `resolvedCurrency`. This usecase reads the SAME
     * `CostEntry.currency` column and did neither: it summed RAW amounts and
     * refused whenever the labels differed. That refusal was not a bug — it is
     * what stopped 100 BGN and 100 EUR being added to 200 of something — but
     * it fires on a SPELLING difference too, and `'EUR'` vs `'EURO'` is not a
     * currency difference. Measured on the owner's own farm (2026-10-31): 10
     * rows `'EUR'`, 3 `'EURO'`, 1 `'BGN'`, no leases at all, and `Калкулатор`
     * withheld cost and margin per дка on every crop.
     *
     * Converting the AMOUNT is the half that makes canonicalising the LABEL
     * safe. Relabelling a lev row EUR without dividing by the peg overstates
     * it by 1.95583x — exactly what `isStoredAsEuro`'s docblock warns about —
     * so the two must happen together or neither.
     *
     * #2793 took the lev half out of BOTH, which is the only way to remove a
     * peg without breaking that rule: `normaliseCostToEur` now refuses `BGN`
     * `FOREIGN` and `canonicalCostCurrency` leaves the label alone, so such a
     * row falls through the branch below with its own code and its own figure.
     * The euro SPELLINGS still fold and still convert, which is the behaviour
     * #2546 was built for and which no production row has needed since the
     * one lev cost entry was deleted on 2026-11-06.
     *
     * A FOREIGN row keeps its raw code AND its raw amount, deliberately. It
     * then trips `cashCostCurrencyMixed` and the figure is withheld, which is
     * today's behaviour and the right one: dropping the row instead would
     * remove real money from a total nobody was told was incomplete.
     */
    const costEntries = costEntriesRaw.map((row) => {
        const n = normaliseCostToEur(dec(row.amount), row.currency);
        if (n.refusal === 'FOREIGN' || n.eur == null) return row;
        return { ...row, amount: n.eur, currency: EXCHANGE_CURRENCY };
    });

    // The chosen parcels of every PARCEL_SUBSET entry, in ONE read.
    //
    // Sequenced after the cost entries because it depends on their ids —
    // the same shape as the `unitIds` lookup above, and the exact remedy
    // D1 prescribes: one batched `IN` plus an in-memory map, never a read
    // per entry.
    const subsetEntryIds = costEntries
        .filter((e) => e.allocationBasis === 'PARCEL_SUBSET')
        .map((e) => e.id);
    const allocationRows = subsetEntryIds.length
        ? await db.costEntryAllocationParcel.findMany({
              where: { tenantId: ctx.tenantId, costEntryId: { in: subsetEntryIds } },
              select: { costEntryId: true, parcelId: true },
              take: ALLOCATION_TAKE + 1,
          })
        : [];
    const allocationsTruncated = allocationRows.length > ALLOCATION_TAKE;
    const allocationParcels = allocationsTruncated
        ? allocationRows.slice(0, ALLOCATION_TAKE)
        : allocationRows;

    // Season WINDOWS, for the owner's "the Season containing the date, else
    // its calendar year" rule (#1530).
    //
    // Read unconditionally rather than only when a CROP entry exists: the
    // alternative is a second query issued conditionally from inside the
    // attribution loop, which is the N+1 shape D1 forbids, and this is one
    // small indexed read on a query set that already runs five.
    //
    // NOT narrowed by `seasonId` even when the caller passed one. A typed cost
    // with no `seasonId` of its own resolves through these windows, and a
    // season-scoped run still has to know which window contains that date —
    // filtering to one season would push every cost outside it onto a
    // calendar-year key and change which plantings it supersedes.
    const seasonRows = await db.season.findMany({
        where: { tenantId: ctx.tenantId, deletedAt: null },
        select: { id: true, startDate: true, endDate: true, year: true },
        orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
        take: SEASON_TAKE + 1,
    });
    const seasonsTruncated = seasonRows.length > SEASON_TAKE;
    const seasons = seasonsTruncated ? seasonRows.slice(0, SEASON_TAKE) : seasonRows;
    const harvestYear = currentHarvestYear();
    const expectedYields = await loadExpectedYields(db, ctx.tenantId, harvestYear);

    return {
        plantings,
        lots,
        units,
        leases,
        parcels,
        hasOwnLand,
        costEntries,
        allocationParcels,
        seasons,
        harvestYear,
        expectedYields,
        // A truncated parcel page silently shrinks an allocation's
        // denominator, so it has to reach the same disclosure every other
        // capped read does rather than being dropped on the floor.
        truncated:
            plantingsTruncated ||
            lotsTruncated ||
            leasesTruncated ||
            parcelsTruncated ||
            costEntriesTruncated ||
            allocationsTruncated ||
            seasonsTruncated,
    };
}

/** Uses without a price, each once however many crops share it. */
function countUnpriced(shares: readonly StockUseShare[]): { noUnitCost: number; unitMismatch: number } {
    const uses = new Set(shares.map((s) => s.use));
    const of = (reason: StockUseShare['use']['unpricedReason']) =>
        [...uses].filter((u) => u.unpricedReason === reason).length;
    return { noUnitCost: of('noUnitCost'), unitMismatch: of('unitMismatch') };
}

export async function getGrainNetWorth(
    ctx: RequestContext,
    opts: { seasonId?: string } = {},
): Promise<GrainNetWorthResult> {
    assertCanRead(ctx);
    const seasonId = opts.seasonId;

    const fetched = await runInTenantContext(ctx, (db) => loadTenantRows(db, ctx, seasonId));

    // Sibling usecase calls — their own transactions/global reads, not
    // nested inside ours (see module docblock).
    const costRollup = await getCostRollupByPlanting(ctx, { seasonId, take: PLANTING_TAKE });
    const stockUse = await getStockUseCost(ctx, { seasonId, withoutSampleLand: fetched.hasOwnLand });

    const exclusions = emptyExclusions();
    const acc = new Map<CanonicalCommodity, CommodityAcc>();
    const unallocated = emptyUnallocated();

    const plantingInfo = buildPlantingInfo(fetched.plantings);
    const allPlantings = [...plantingInfo.values()];

    // ── 1. Standing crop ──
    //
    // The farm's number for a crop is for ONE harvest: it fills a planting of
    // that year's season, or of none, and the fields that have no planting (below).
    const yearOfSeason = new Map(fetched.seasons.map((s) => [s.id, seasonHarvestYear(s)]));
    const farmYields = seasonId === undefined || yearOfSeason.get(seasonId) === fetched.harvestYear
        ? fetched.expectedYields
        : new Map<CanonicalCommodity, number>();
    computeStandingCrop(allPlantings, acc, exclusions, (p) =>
        p.commodity == null || (p.seasonId != null && yearOfSeason.get(p.seasonId) !== fetched.harvestYear)
            ? null
            : (farmYields.get(p.commodity) ?? null));

    // ── 2. Grain on hand ──
    const unitById = new Map(fetched.units.map((u) => [u.id, u]));
    computeGrainOnHand(fetched.lots, unitById, acc, exclusions);

    // ── 3a-bis. The farmer's own per-crop figures, FIRST ──
    //
    // Before the uses, because its result decides which of them are
    // replaced. Reversing the two would accumulate the consumption cost and
    // then have nothing to remove it from — the skip has to happen as the
    // rows are read, not afterwards.
    const supersededByTyped = computeTypedCropCost(
        fetched.costEntries,
        fetched.seasons,
        acc,
        exclusions,
    );

    // ── 3a. Money typed on journal entries (reused from cost-rollup) ──
    computeJournalCost(costRollup.rows, plantingInfo, acc, exclusions);

    // ── 3a-ter. Stock used on the crop, by planting or by parcel ──
    const replacedByTyped = computeStockUseCost(stockUse.shares, acc, exclusions, supersededByTyped);

    // ── 3b. Rent, attributed parcel → planting ──
    const plantingsByParcel = new Map<string, PlantingInfo[]>();
    for (const p of allPlantings) {
        if (!p.parcelId) continue;
        let group = plantingsByParcel.get(p.parcelId);
        if (!group) {
            group = [];
            plantingsByParcel.set(p.parcelId, group);
        }
        group.push(p);
    }
    computeRent(fetched.leases, plantingsByParcel, acc, exclusions, unallocated);

    // ── 3c/6. Payroll, direct + pro-rata by area ──
    const knownCommodityPlantings = allPlantings.filter((p) => p.commodity != null);
    const plantingsBySeason = new Map<string | null, PlantingInfo[]>();
    for (const p of knownCommodityPlantings) {
        let group = plantingsBySeason.get(p.seasonId);
        if (!group) {
            group = [];
            plantingsBySeason.set(p.seasonId, group);
        }
        group.push(p);
    }
    // ONLY the PAYROLL category reaches the cost side. Every other
    // category is a purchase or a cash settlement of an accrual, and both
    // would double-count against consumption-based crop cost or the
    // lease-terms rent accrual — see COST_METRICS.GRAIN_CASH_OUT.
    const payrollEntries = fetched.costEntries.filter((e) => e.category === 'PAYROLL');

    // The land a spread can reach, assembled ONCE from rows already in
    // memory — the allocator itself performs no I/O.
    const parcelInfos: ParcelInfo[] = fetched.parcels.map((p: ParcelRow) => ({
        id: p.id,
        areaHa: dec(p.areaHa),
        commodity: normalizeCommodity(p.cropType),
    }));
    const knownPlantingsByParcel = new Map<string, PlantingInfo[]>();
    for (const [parcelId, group] of plantingsByParcel) {
        const known = group.filter((p) => p.commodity != null);
        if (known.length > 0) knownPlantingsByParcel.set(parcelId, known);
    }
    const subsetByEntry = new Map<string, string[]>();
    for (const link of fetched.allocationParcels as AllocationParcelRow[]) {
        const bucket = subsetByEntry.get(link.costEntryId);
        if (bucket) bucket.push(link.parcelId);
        else subsetByEntry.set(link.costEntryId, [link.parcelId]);
    }
    const land: AllocationLand = {
        parcels: parcelInfos,
        parcelById: new Map(parcelInfos.map((p) => [p.id, p])),
        knownPlantingsByParcel,
        subsetByEntry,
    };

    // ── The OCCUPIED area, per commodity (#1512) ──
    //
    // Under the same partition the spread uses: a parcel's plantings if it has
    // any, else the parcel itself. Computed from rows already in memory — no
    // I/O — and deliberately NOT folded into `standingCropAreaHa`, which is
    // the yield-covered area and must stay matched to `standingCropExpectedKg`
    // or `standingValuePerDca` stops meaning anything.
    const occupied = occupiedAreaHaByTarget(parcelInfos, knownPlantingsByParcel);
    /** The same land piece by piece: support has a minimum per parcel. */
    const landPieces = new Map<CanonicalCommodity, number[]>();
    const occupy = (commodity: CanonicalCommodity, areaHa: number) => {
        ensureAcc(acc, commodity).occupiedAreaHa += areaHa;
        const pieces = landPieces.get(commodity);
        if (pieces) pieces.push(areaHa);
        else landPieces.set(commodity, [areaHa]);
    };
    for (const [plantingId, areaHa] of occupied.byTarget) {
        const info = plantingInfo.get(plantingId);
        if (info?.commodity == null) continue; // known-commodity by construction.
        occupy(info.commodity, areaHa);
    }
    for (const [parcelId, areaHa] of occupied.byParcel) {
        const commodity = land.parcelById.get(parcelId)?.commodity;
        // A fallback parcel whose own `cropType` names no commodity occupies
        // land for NO crop. It belongs in no row, and adding it to one would
        // inflate that crop's denominator and depress its rate.
        if (commodity == null) continue;
        occupy(commodity, areaHa);
        const yieldKgPerHa = farmYields.get(commodity);
        if (yieldKgPerHa === undefined) continue;
        const a = ensureAcc(acc, commodity);
        a.standingCropExpectedKg = round2(a.standingCropExpectedKg + areaHa * yieldKgPerHa);
        a.standingCropAreaHa = round3(a.standingCropAreaHa + areaHa);
    }
    for (const [commodity, a] of acc) a.farmYieldKgPerHa = farmYields.get(commodity) ?? null;

    computePayroll(
        payrollEntries,
        plantingInfo,
        plantingsBySeason,
        knownCommodityPlantings,
        acc,
        exclusions,
        land,
        unallocated,
    );

    // ── 3e. Imputed land charge — owned land, at the farm's own rate ──
    //
    // Owned is derived by SUBTRACTING the active-lease parcel set already
    // loaded above, not by asking the database again with a fourth copy of
    // the active-lease predicate.
    const leasedParcelIds = new Set(fetched.leases.map((l) => l.parcelId));
    const ownedParcelIds = new Set(
        parcelInfos.filter((p) => !leasedParcelIds.has(p.id)).map((p) => p.id),
    );
    computeOwnedArea(allPlantings, ownedParcelIds, acc);
    const imputedPerHa = computeImputedLandRate(fetched.leases);

    // Cash-out: EVERY entry, grouped by the currency it was recorded in.
    // Never summed across currencies — there is no FX table in this repo,
    // and one blended figure would be a number nobody could reconcile.
    const cashOut = computeCashOut(fetched.costEntries);

    // ── 4. Price — one batched lookup for every commodity touched ──
    const commodities = [...acc.keys()].sort(byCanonicalOrder);
    const references = await getMarketReferences(commodities);

    const support = farmSupport(
        commodities.map((commodity) => ({ commodity, parcelsHa: landPieces.get(commodity) ?? [] })),
        parcelInfos.reduce((sum, p) => sum + p.areaHa, 0),
    );
    const supportOf = new Map(support.crops.map((c) => [c.commodity, c.amount]));

    const rows = commodities.map((commodity) =>
        finalizeRow(
            commodity,
            acc.get(commodity) ?? newAcc(),
            references.get(commodity) ?? null,
            exclusions,
            imputedPerHa,
            supportOf.get(commodity) ?? 0,
        ),
    );

    // A FOLD over rows already computed. `totalAmount` is null when ANY
    // row was refused for want of a rate — a partial total here would read
    // as the farm's whole opportunity cost while silently omitting the
    // land the rate could not price.
    const imputedAreaHa = round3(rows.reduce((s, r) => s + r.imputedLandChargeAreaHa, 0));
    const imputedRefused = rows.some((r) => r.imputedLandChargeRefusalCode != null);
    const imputedLandCharge: GrainImputedLandCharge = {
        perHa: imputedPerHa,
        areaHa: imputedAreaHa,
        totalAmount: imputedRefused
            ? null
            : round2(rows.reduce((s, r) => s + (r.imputedLandCharge ?? 0), 0)),
        refusalCode: imputedRefused ? 'NO_OBSERVED_RENT_RATE' : null,
    };

    // De-duplicate + sort every exclusion list — several sources can name
    // the same planting/lease (e.g. a planting with no yield estimate AND
    // an unknown commodity would only ever land in ONE of the two lists,
    // but a planting can be pushed by both cost and payroll attribution).
    exclusions.plantingsUnknownCommodity = [...new Set(exclusions.plantingsUnknownCommodity)].sort();
    exclusions.plantingsMissingYieldEstimate = [...new Set(exclusions.plantingsMissingYieldEstimate)].sort();
    exclusions.leasesProduceRentUnpriced = [...new Set(exclusions.leasesProduceRentUnpriced)].sort();
    exclusions.payrollUnattributable = [...new Set(exclusions.payrollUnattributable)].sort();
    exclusions.commoditiesWithNoPrice = [...new Set(exclusions.commoditiesWithNoPrice)].sort();

    // ── Labelling pass ──
    //
    // ONE pass over ids already collected, resolved against rows already
    // in memory. No query: the selects above were widened by a few columns
    // (parcel.name, cropType.name, lessorName, supplier, description,
    // incurredOn) rather than adding a read, so this cannot trip D1 and
    // costs nothing per entry.
    const label = buildExclusionLabels({
        plantings: fetched.plantings,
        lots: fetched.lots,
        units: new Map(fetched.units.map((u) => [u.id, u.key])),
        leases: fetched.leases,
        costEntries: fetched.costEntries,
    });
    const labelled: GrainNetWorthExclusions = {
        plantingsMissingYieldEstimate: exclusions.plantingsMissingYieldEstimate.map((id) => ({
            id,
            label: label.planting(id),
        })),
        plantingsUnknownCommodity: exclusions.plantingsUnknownCommodity.map((id) => ({
            id,
            label: label.planting(id),
        })),
        lotsUnresolvedUnit: exclusions.lotsUnresolvedUnit.map((e) => ({
            id: e.lotId,
            label: label.lot(e.lotId, e.unitKey),
        })),
        lotsUnknownCommodity: exclusions.lotsUnknownCommodity.map((id) => ({
            id,
            label: label.lot(id),
        })),
        // The id IS the commodity slug, and the label with it: commodity
        // names are the one thing here the CLIENT can translate, and it
        // already does everywhere else on this page.
        commoditiesWithNoPrice: exclusions.commoditiesWithNoPrice.map((id) => ({
            id,
            label: id,
        })),
        leasesUnresolvedRent: exclusions.leasesUnresolvedRent.map((e) => ({
            id: e.leaseId,
            label: label.lease(e.leaseId),
        })),
        leasesUnattributed: exclusions.leasesUnattributed.map((id) => ({
            id,
            label: label.lease(id),
        })),
        leasesProduceRentUnpriced: exclusions.leasesProduceRentUnpriced.map((id) => ({
            id,
            label: label.lease(id),
        })),
        payrollUnattributable: exclusions.payrollUnattributable.map((id) => ({
            id,
            label: label.costEntry(id),
        })),
        typedCostNoCommodity: exclusions.typedCostNoCommodity.map((id) => ({
            id,
            label: label.costEntry(id),
        })),
        // DEDUPED: one planting can appear once per rollup row, and the count
        // is printed. A number that can double is a number somebody will
        // eventually read as "two plantings".
        consumptionSupersededByTyped: [...new Set(exclusions.consumptionSupersededByTyped)].map(
            (id) => ({ id, label: label.planting(id) }),
        ),
    };

    return {
        generatedAt: new Date().toISOString(),
        seasonId: seasonId ?? null,
        harvestYear: fetched.harvestYear,
        rows,
        // A FOLD over rows already computed — no additional read, so the
        // D1/D2 query guardrails are untouched. Computed here rather than
        // in the island because /grain/calculator's stated property is
        // that it "never re-derives a cost, a yield or a price", and a
        // client-side reduce over money is exactly that.
        farm: {
            totals: foldFarmTotals(rows),
            // The per-decare rates, folded for the same reason the money is
            // (#2249): the phone was computing them itself in `FarmFigures`
            // while the web showed only `totals`, and two clients dividing the
            // same sums by their own choice of denominator drift.
            perArea: foldFarmPerArea(rows),
            refusedWithoutCurrency: rows
                .filter((r) => r.netWorth == null && r.priceCurrency == null)
                .map((r) => r.commodity)
                .sort(),
        },
        exclusions: labelled,
        // Counted per USE, NOT summed from `rows`: one use on two crops is on
        // both rows, and the per-commodity counts would double it.
        unvalued: countUnpriced(stockUse.shares),
        stockUse: summariseStockUse(stockUse.shares, replacedByTyped, stockUse.capped),
        // Beside the cost side, never inside it. Per currency, never
        // blended — see COST_METRICS.GRAIN_CASH_OUT.
        cashOut,
        // Also beside, and for the same reason: there is no commodity to
        // charge. `Σ rows` is short by exactly this; printing it is what
        // makes the conservation visible instead of merely true.
        unallocatedToCrop: finalizeUnallocated(unallocated),
        imputedLandCharge,
        support,
        truncated: fetched.truncated || costRollup.truncated || stockUse.capped,
    };
}
