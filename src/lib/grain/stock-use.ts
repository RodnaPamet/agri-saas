/**
 * Used stock as the calculator reports it: the shapes, and the one fold that
 * turns attributed uses into the farm's figures.
 *
 * Pure, so the promise a farmer can check with a pencil — crops + «без култура»
 * + «без парцел» = everything used — is kept in one place without a database.
 *
 * The figures are GROSS: what left the store. A crop's own cost is net of what
 * a typed cost replaced, and `replacedByTyped` is exactly that difference.
 */
import type { CostCategory } from '@prisma/client';

import { EXCHANGE_CURRENCY } from '@/lib/exchange/currency';
import type { CanonicalCommodity } from '@/lib/market/commodity-vocabulary';

/** Why a use has no price. The names are the calculator's existing ones. */
export type UnpricedReason = 'noUnitCost' | 'unitMismatch';

/** One product drawn from one lot for one piece of work. */
export interface StockUse {
    logEntryId: string | null;
    lotId: string;
    lotCode: string;
    itemId: string;
    productName: string;
    category: CostCategory;
    /** The day of use: the entry's, or the movement's own when it has none. */
    usedOn: Date;
    parcelId: string | null;
    /** Null exactly when `unpricedReason` is set. */
    amount: number | null;
    /** `EUR` for every spelling of the euro and for an unrecorded currency. */
    currency: string;
    unpricedReason: UnpricedReason | null;
}

/** A use, or the part of it that one crop carries. */
export interface StockUseShare {
    /** The use it came from: a count of uses must not count its parts. */
    use: StockUse;
    amount: number | null;
    /** Null for a crop outside the vocabulary and for no crop at all. */
    commodity: CanonicalCommodity | null;
    plantingId: string | null;
    /** The season of the planting that carries it, when one does. */
    seasonId: string | null;
    harvestYear: number;
}

export interface CategoryAmount {
    category: CostCategory;
    amount: number;
}

/** Measured use a typed cost stands in for, on one crop and one kind. */
export interface ReplacedUse extends CategoryAmount {
    commodity: CanonicalCommodity;
}

export interface StockUseSummary {
    /** Everything used and priced in `currency`, attributed or not. */
    total: number;
    currency: string;
    byCategory: CategoryAmount[];
    /** Per crop; `commodity: null` is a parcel without a crop we price. */
    byCrop: { commodity: CanonicalCommodity | null; amount: number }[];
    /** Uses with no price: in no amount above, so the total is a floor. */
    unpriced: {
        count: number;
        products: string[];
        /** The lots they came from: a price is typed on a lot, not a product. */
        lots: { lotId: string; lotCode: string; productName: string }[];
    };
    /** Used with no parcel recorded, so no crop can carry it. */
    withoutParcel: number;
    replacedByTyped: ReplacedUse[];
    /** Currencies other than `currency` whose uses are in no amount above. */
    otherCurrencies: string[];
    capped: boolean;
}

/** Money is added in whole cents: shares are cent-exact and must stay so. */
const cents = (n: number) => Math.round(n * 100);
const add = <K>(map: Map<K, number>, key: K, amount: number) => map.set(key, (map.get(key) ?? 0) + cents(amount));

/** Largest first, then by name, so two loads of one page read the same. */
const ranked = <K>(map: Map<K, number>): [K, number][] =>
    [...map]
        .filter(([, c]) => c !== 0)
        .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
        .map(([k, c]) => [k, c / 100]);

/** Money per kind, as rows. */
export function categoryAmounts(byCategory: ReadonlyMap<CostCategory, number>): CategoryAmount[] {
    const inCents = new Map([...byCategory].map(([k, v]) => [k, cents(v)] as const));
    return ranked(inCents).map(([category, amount]) => ({ category, amount }));
}

export function summariseStockUse(
    shares: readonly StockUseShare[],
    replacedByTyped: readonly ReplacedUse[],
    capped: boolean,
): StockUseSummary {
    const byCategory = new Map<CostCategory, number>();
    const byCrop = new Map<CanonicalCommodity | null, number>();
    const other = new Set<string>();
    const unpriced = new Set<StockUse>();
    let total = 0;
    let withoutParcel = 0;

    for (const s of shares) {
        if (s.amount == null) {
            unpriced.add(s.use);
            continue;
        }
        // Never converted and never added in: there is no exchange rate here.
        if (s.use.currency !== EXCHANGE_CURRENCY) {
            other.add(s.use.currency);
            continue;
        }
        total += cents(s.amount);
        add(byCategory, s.use.category, s.amount);
        // A planting named by the entry is a crop even when no parcel is.
        if (s.use.parcelId == null && s.plantingId == null) withoutParcel += cents(s.amount);
        else add(byCrop, s.commodity, s.amount);
    }

    const lots = [
        ...new Map(
            [...unpriced].map(({ lotId, lotCode, productName }) => [lotId, { lotId, lotCode, productName }]),
        ).values(),
    ].sort(
        (a, b) =>
            a.productName.localeCompare(b.productName) ||
            a.lotCode.localeCompare(b.lotCode) ||
            a.lotId.localeCompare(b.lotId),
    );
    return {
        total: total / 100,
        currency: EXCHANGE_CURRENCY,
        byCategory: ranked(byCategory).map(([category, amount]) => ({ category, amount })),
        byCrop: ranked(byCrop).map(([commodity, amount]) => ({ commodity, amount })),
        unpriced: { count: unpriced.size, products: [...new Set(lots.map((l) => l.productName))], lots },
        withoutParcel: withoutParcel / 100,
        replacedByTyped: [...replacedByTyped],
        otherCurrencies: [...other].sort(),
        capped,
    };
}
