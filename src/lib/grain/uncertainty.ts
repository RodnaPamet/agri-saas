/**
 * ONE vocabulary for "this number is not what it appears".
 *
 * The grain calculator spoke four dialects at once — an em-dash plus a
 * server-authored English sentence for a refusal, a badge plus a sentence
 * for an allocation, a count plus an accordion for exclusions, and a
 * header-description takeover for truncation. Each was defensible alone.
 * Together they were four languages on one screen, and a reader had to
 * learn each of them separately to know which figures to trust.
 *
 * These states are that vocabulary. Every surface — the headline, the
 * lines of the sum, a table cell — expresses a given state the SAME way,
 * so it is learned once.
 *
 * ── Why there are two bounded states and not one ────────────────────
 *
 * When a consumption could not be priced, `cashCostTotal` is a FLOOR: the
 * cost is AT LEAST X. Net worth is assets minus cost, so the same cause
 * makes the net AT MOST Y. The bound points the other way on the other
 * number, and calling a floor "at most" would be plainly wrong — so the
 * cost line and the headline carry opposite bounds from one cause.
 *
 * That direction is the whole point of the fix. The page used to print
 * the headline as a definite figure and put the caveat under a panel's
 * cost line two surfaces away: a farmer reading the big number was being
 * told a bound and shown a value.
 *
 * @module lib/grain/uncertainty
 */

import { commodityLabel } from '@/lib/market/commodity-label';

export const UNCERTAINTY = {
    /** Nothing qualifies this figure. */
    EXACT: 'exact',
    /** A floor — the true value is this or more (an incomplete cost). */
    AT_LEAST: 'atLeast',
    /** A ceiling — the true value is this or less (a net over a floor cost). */
    AT_MOST: 'atMost',
    /** Apportioned by a rule, not measured against this crop. */
    ALLOCATED: 'allocated',
    /** Records were left out of the figure, and are named. */
    PARTIAL: 'partial',
    /** Withheld, with a reason. Never a blank and never a zero. */
    REFUSED: 'refused',
} as const;

export type UncertaintyState = (typeof UNCERTAINTY)[keyof typeof UNCERTAINTY];

/** The row fields the vocabulary reads — nothing more, so it stays pure. */
export interface UncertaintyInput {
    unvaluedNoUnitCost: number;
    unvaluedUnitMismatch: number;
    /**
     * Cost entries that reached NO commodity. See `costIsFloor` — this is the
     * second way a cost total can be incomplete, and it was invisible.
     */
    unattributedCostEntries: number;
    payrollAllocated: boolean;
    netWorth: number | null;
}

/**
 * True when the cost total is incomplete. TWO causes, and they are
 * independent — either alone makes `cashCostTotal` a floor rather than a
 * total, and neither changes a figure.
 *
 *   · **unvalued consumption** — the usecase could not price a movement. The
 *     planting is counted; only the money is missing.
 *   · **unattributed entries** — a cost exists and reached no commodity at
 *     all, so it is missing from every per-commodity figure rather than from
 *     one of them.
 *
 * The second was added for #1530 and is the reason this docblock now lists
 * causes. Before it, a farm whose costs could not be attributed reached
 * `UNCERTAINTY.EXACT`: the figure read as exact while being structurally
 * short, which is the one thing the whole vocabulary exists to prevent.
 *
 * NOT a cause: `unallocatedToCrop`. A spread that lands on idle land is
 * deliberately not redistributed, so each commodity's share is EXACT and the
 * farm total is simply split between crops and fallow. Treating that as a
 * floor would qualify a figure that is right.
 */
export function costIsFloor(
    row: Pick<
        UncertaintyInput,
        'unvaluedNoUnitCost' | 'unvaluedUnitMismatch' | 'unattributedCostEntries'
    >,
): boolean {
    return (
        row.unvaluedNoUnitCost > 0 ||
        row.unvaluedUnitMismatch > 0 ||
        row.unattributedCostEntries > 0
    );
}

/**
 * How to qualify the headline net worth.
 *
 * REFUSED outranks the bound: there is no figure to put a ceiling on, and
 * "at most —" is noise stacked on a refusal.
 */
export function netWorthUncertainty(row: UncertaintyInput): UncertaintyState {
    if (row.netWorth == null) return UNCERTAINTY.REFUSED;
    if (costIsFloor(row)) return UNCERTAINTY.AT_MOST;
    return UNCERTAINTY.EXACT;
}

/**
 * How to qualify the cost total.
 *
 * The BOUND outranks the allocation when both apply: an apportioned share
 * of a total that is itself incomplete is, first, incomplete. The
 * allocation is still stated in its own treatment beside the line — this
 * picks which qualifier rides the NUMBER.
 */
export function costUncertainty(row: UncertaintyInput): UncertaintyState {
    if (costIsFloor(row)) return UNCERTAINTY.AT_LEAST;
    if (row.payrollAllocated) return UNCERTAINTY.ALLOCATED;
    return UNCERTAINTY.EXACT;
}

/**
 * The state a FARM-level total carries, composed from its rows.
 *
 * A total is a new figure and it would be easy to give it new words. It
 * gets the same six states, so a farmer who has learned what "at most"
 * means on one crop reads it the same way on the farm.
 *
 * ── The precedence is the argument ──────────────────────────────────
 *
 * PARTIAL outranks every bound. "At most X" invites the reader to treat X
 * as the ceiling for the FARM; if two commodities are missing from the
 * total, that claim is not merely imprecise, it is about a different farm.
 * Incompleteness has to be said first.
 *
 * Below PARTIAL, the order matches {@link costUncertainty} exactly — bound
 * before allocation — so the row level and the farm level cannot disagree
 * about which qualifier matters more.
 *
 * A REFUSED row contributes NOTHING to the bound. Its cost is not in the
 * total, so it cannot make the total a ceiling; it makes the total
 * incomplete, which `refusedCount` already says.
 *
 * Nothing computable at all is REFUSED, not "partial with everything
 * missing" — there is no total to qualify. An empty farm is the same
 * answer rather than a confident zero.
 */
export function composeFarmUncertainty(rows: readonly UncertaintyInput[]): {
    state: UncertaintyState;
    refusedCount: number;
} {
    const contributing = rows.filter((r) => r.netWorth != null);
    const refusedCount = rows.length - contributing.length;

    if (contributing.length === 0) return { state: UNCERTAINTY.REFUSED, refusedCount };
    if (refusedCount > 0) return { state: UNCERTAINTY.PARTIAL, refusedCount };
    if (contributing.some(costIsFloor)) return { state: UNCERTAINTY.AT_MOST, refusedCount };
    if (contributing.some((r) => r.payrollAllocated)) {
        return { state: UNCERTAINTY.ALLOCATED, refusedCount };
    }
    return { state: UNCERTAINTY.EXACT, refusedCount };
}

// ─── Refusal reason codes ────────────────────────────────────────────

/**
 * Every reason `getGrainNetWorth` can withhold net worth for.
 *
 * The usecase returns a CODE plus parameters so the client can translate;
 * it also returns the English sentence it always did, and that is not
 * redundancy. A client meeting a code it does not recognise — an older
 * bundle against a newer server — must still be able to explain itself,
 * because "a refusal is always explained" is the property this page is
 * built around. An untranslated explanation beats a bare em-dash.
 */
export const NET_WORTH_REFUSAL_CODES = [
    /** No market price for the commodity. Params: `{ commodity }`. */
    'NO_MARKET_PRICE',
    /** Costs recorded in more than one currency; blending would misstate. */
    'MIXED_COST_CURRENCY',
    /** `ParcelLease` has no currency column, so rent cannot be combined. */
    'RENT_CURRENCY_UNRECORDED',
    /** Cost currency ≠ price currency. Params: `{ costCurrency, priceCurrency }`. */
    'COST_PRICE_CURRENCY_MISMATCH',
] as const;

export type NetWorthRefusalCode = (typeof NET_WORTH_REFUSAL_CODES)[number];

/**
 * Why an imputed land charge could not be stated.
 *
 * Its own list rather than a member of the one above, because the two
 * refuse DIFFERENT figures: a net worth withheld says nothing about the
 * opportunity cost of the land, and a missing rent rate says nothing about
 * net worth. Sharing one union would let a client show a rate refusal
 * where a net-worth refusal belongs.
 *
 * There is exactly one reason today, and that is not an argument for a
 * bare boolean: `COST_METRICS.IMPUTED_LAND_CHARGE` is refused rather than
 * zeroed, and a refusal without a nameable reason is the failure mode this
 * whole vocabulary exists to prevent.
 */
export const IMPUTED_LAND_CHARGE_REFUSAL_CODES = [
    /** The farm has no resolved MONEY lease to observe a rate from. */
    'NO_OBSERVED_RENT_RATE',
] as const;

export type ImputedLandChargeRefusalCode =
    (typeof IMPUTED_LAND_CHARGE_REFUSAL_CODES)[number];

const CODE_SET: ReadonlySet<string> = new Set(NET_WORTH_REFUSAL_CODES);

/** Narrowing guard — an unknown code sends the caller to the English fallback. */
export function isKnownRefusalCode(
    code: string | null | undefined,
): code is NetWorthRefusalCode {
    return code != null && CODE_SET.has(code);
}

/**
 * The sentence to show for a withheld net worth.
 *
 * Pure, and takes its translator as an argument, so the FALLBACK PATH can
 * be proven without a render: this is the function that guarantees no
 * refusal ever appears bare, and that guarantee should not depend on a
 * component tree to demonstrate.
 *
 * A recognised code is translated. Anything else — an unrecognised code,
 * a null code from an older payload — returns the server's English. Only
 * a refusal with no reason at all yields null, and the usecase's own
 * contract forbids that (see the invariant in its tests).
 */
/**
 * Localise the interpolation values a refusal carries, before they are
 * substituted into a translated sentence.
 *
 * `NO_MARKET_PRICE` carries `{ commodity }`, and that value is the CANONICAL
 * SLUG — `wheat`, not `Пшеница` — because it is an identity everywhere else in
 * the system. Substituted raw it produces
 *
 *     Няма налична пазарна цена за wheat.
 *
 * a Bulgarian sentence with an English key inside it. That is the same defect
 * the Exchange list had before `commodityLabel` existed, one layer further in:
 * there the slug WAS the rendered value, here it is a value inside one — which
 * is why translating the sentence did not fix it, and why it sat unnoticed
 * behind a branch no tenant had hit.
 *
 * Only `commodity` needs this today. `costCurrency` / `priceCurrency` are ISO
 * codes and are correct as they stand: a currency code is not translated, it
 * is the same three letters in every locale.
 *
 * `translateCommodity` is a translator scoped to `trends.commodities` — the
 * one catalogue that covers every canonical slug in both locales.
 */
export function localiseRefusalParams(
    params: Record<string, string> | null | undefined,
    translateCommodity: (key: string) => string,
): Record<string, string> | null {
    if (!params) return null;
    if (typeof params.commodity !== 'string' || !params.commodity) return params;
    return { ...params, commodity: commodityLabel(translateCommodity, params.commodity) };
}

export function explainRefusal(
    code: string | null | undefined,
    params: Record<string, string> | null | undefined,
    fallbackEnglish: string | null,
    translate: (key: string, values?: Record<string, string>) => string,
): string | null {
    if (isKnownRefusalCode(code)) return translate(`refusal.${code}`, params ?? {});
    return fallbackEnglish;
}

/**
 * A net worth of 0 made of nothing: no harvest expected, no grain, no cost. It
 * is not known, so it is not said as «0,00» (owner, 2026-12-29).
 */
export function nothingToValue(sum: {
    netWorth: number | null;
    standingCropValue: number | null;
    grainOnHandValue: number | null;
    rentCostProduceValue: number | null;
    cashCostTotal: number;
}): boolean {
    return sum.netWorth === 0 && !sum.standingCropValue && !sum.grainOnHandValue && !sum.rentCostProduceValue && sum.cashCostTotal === 0;
}
