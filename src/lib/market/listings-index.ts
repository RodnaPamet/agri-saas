/**
 * Own-listings weekly price index — PURE, no DB.
 *
 * Computes a WEEKLY MEDIAN price per (commodity, currency) across ALL
 * tenants' ACTIVE ExchangeListings. This is cross-tenant by design (a market
 * signal only makes sense pooled), so PRIVACY is enforced by a k-anonymity
 * floor: a (commodity, currency) group is emitted ONLY when it draws on at
 * least `LISTINGS_K_ANON_FLOOR` DISTINCT sellers. Below the floor the group is
 * suppressed entirely. The emitted point carries only `{ median, count }` —
 * never a listing id or tenant id.
 *
 * Kept prisma-free so the k-anonymity invariant is unit-testable in memory.
 *
 * ## A seller is an OWNER, not a farm
 *
 * One person may own up to ten farms, so ten farms can be one opinion about
 * the price. Farms that share an owner are ONE seller: they count once towards
 * the floor and once in the median.
 *
 * ## The median is per seller, not per listing
 *
 * The estimator used to push one price per LISTING while counting one entry
 * per TENANT. A tenant with 100 listings at 9 999 alongside two tenants with
 * one listing each published 9 999 as "the market price" — and reported
 * `count: 3`, which actively reassured the reader that three independent
 * parties agreed. One account could set the number the whole product quotes,
 * at no cost and with no signal.
 *
 * Each seller is therefore collapsed to its OWN median first, and the
 * published figure is the median of those. One seller is one vote however
 * many listings it posts, so moving the index requires moving a majority of
 * distinct sellers — which is what the k-anonymity floor was always assuming.
 *
 * The floor itself is unchanged: it is a PRIVACY practice and it was correct.
 *
 * @module lib/market/listings-index
 */

import { normalizeCommodity, type CanonicalCommodity } from './commodity-vocabulary';

/** Minimum DISTINCT sellers required to publish a (commodity, currency) group. */
export const LISTINGS_K_ANON_FLOOR = 3;

/** One ACTIVE listing's price-relevant fields (all listings are per-tonne). */
export interface ListingPriceRow {
    /**
     * Raw commodity as stored on the listing. Normalised to the canonical
     * vocabulary HERE rather than assumed canonical, because the column has
     * been free text since it shipped and holds Title-Case, lowercase and
     * Bulgarian spellings of the same grain.
     */
    commodity: string;
    /** Price per tonne (listings with a null price are pre-filtered out). */
    pricePerTonne: number;
    /** Listing currency (BGN default). */
    priceCurrency: string;
    /** Owning tenant — used ONLY to count distinct sellers, never stored. */
    sellerTenantId: string;
    /** The farm's OWNERs' user ids, on the same terms. Empty counts the farm itself. */
    sellerOwnerIds: readonly string[];
}

/** A k-anon-cleared weekly median for one (commodity, currency). */
export interface ListingMedianGroup {
    /** Canonical slug — matches `MarketPriceSeries.commodity` exactly. */
    commodity: CanonicalCommodity;
    currency: string;
    /** Chart unit — all exchange prices are per tonne. */
    unit: string;
    /** Median price per tonne, rounded to 2 dp. */
    median: number;
    /** Number of DISTINCT contributing sellers (≥ floor). */
    count: number;
}

/** Median of a non-empty numeric list (mean of the two middles when even). */
function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const m = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
    return Math.round(m * 100) / 100;
}

/**
 * Which seller each farm is: farms joined by a shared owner get one id, through
 * as many farms as the chain has (union-find over farms and owners).
 */
function sellerOf(rows: readonly ListingPriceRow[]): (tenantId: string) => string {
    const parent = new Map<string, string>();
    const find = (x: string): string => {
        let root = x;
        while ((parent.get(root) ?? root) !== root) root = parent.get(root)!;
        parent.set(x, root);
        return root;
    };
    for (const r of rows) {
        for (const owner of r.sellerOwnerIds) parent.set(find(`farm:${r.sellerTenantId}`), find(`owner:${owner}`));
    }
    return (tenantId) => find(`farm:${tenantId}`);
}

/**
 * Compute the k-anonymised weekly median index. Groups by (commodity,
 * currency); suppresses any group backed by fewer than
 * `LISTINGS_K_ANON_FLOOR` distinct sellers; returns the survivors sorted
 * deterministically.
 */
export function computeListingsMedianIndex(rows: ListingPriceRow[]): ListingMedianGroup[] {
    const seller = sellerOf(rows);
    // Prices BY SELLER, not a flat price list — see the module docblock.
    const groups = new Map<
        string,
        { commodity: CanonicalCommodity; currency: string; bySeller: Map<string, number[]> }
    >();

    for (const r of rows) {
        if (!Number.isFinite(r.pricePerTonne)) continue;
        // An unrecognised spelling is SKIPPED rather than grouped under its raw
        // form: a one-off group can never clear the k-anon floor anyway, and
        // admitting it would let free text fragment a real group's tenants.
        const commodity = normalizeCommodity(r.commodity);
        if (!commodity) continue;
        const currency = r.priceCurrency || 'BGN';
        const key = `${commodity}||${currency}`;
        let g = groups.get(key);
        if (!g) {
            g = { commodity, currency, bySeller: new Map() };
            groups.set(key, g);
        }
        const who = seller(r.sellerTenantId);
        const list = g.bySeller.get(who);
        if (list) list.push(r.pricePerTonne);
        else g.bySeller.set(who, [r.pricePerTonne]);
    }

    const out: ListingMedianGroup[] = [];
    for (const g of groups.values()) {
        // k-anonymity: suppress groups drawing on too few distinct sellers.
        if (g.bySeller.size < LISTINGS_K_ANON_FLOOR) continue;
        // One vote per seller: collapse each seller's listings to that seller's
        // own median, then take the median across sellers.
        const sellerMedians = [...g.bySeller.values()].map((prices) => median(prices));
        out.push({
            commodity: g.commodity,
            currency: g.currency,
            unit: `${g.currency}/t`,
            median: median(sellerMedians),
            count: g.bySeller.size,
        });
    }

    out.sort((a, b) => a.commodity.localeCompare(b.commodity) || a.currency.localeCompare(b.currency));
    return out;
}
