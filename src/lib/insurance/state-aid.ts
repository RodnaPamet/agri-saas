/**
 * What the state gives back of a crop insurance premium.
 *
 * Наредба № 2 от 2025 г. of the Ministry of Agriculture (intervention II.E2-1,
 * State Gazette 24/2025, in euro since 63/2025), run by ДФ «Земеделие». Read on
 * 27 December 2026: чл. 7 (rate and ceilings), чл. 5 (areas), чл. 6 (policies).
 *
 *   the smaller of 70 % of the premium without the 2 % tax, and €38.65 a hectare
 *
 * The insured sum is not in it: it counts only through the premium. The law says
 * «до», and one coefficient cuts every payment when the money is not enough, so
 * this is the most a farm can get and is shown so.
 *
 * The ordinance names GROUPS and no crops. A product carries a group only where
 * the crop is a cereal or an oilseed beyond doubt; for the rest (legumes, beet,
 * potatoes, mixtures) nothing is calculated and the farmer is told to ask.
 *
 * A policy with fire in it gets nothing (чл. 6, ал. 6): the ordinance pays only
 * for policies that hold weather events and nothing else.
 */
import { MAX_AREA_DCA } from './premium';

export type StateAidGroup = 'cereals' | 'oilseeds';

export const STATE_AID = {
    rateBp: 7_000,
    /** чл. 7, ал. 2, т. 3: cereals and oilseeds. */
    capCentsPerHa: 3_865,
    /** чл. 5, ал. 2: the first 1000 ha of a farm. */
    firstDca: 10_000,
    source:
        'https://www.mzh.government.bg/media/filer_public/2025/08/06/naredba__2_ot_2025_g.docx',
} as const;

/** The parts of the explanation, in order. */
export const STATE_AID_FACTS = ['amount', 'who', 'how', 'when'] as const;

export interface StateAid {
    aidCents: number;
    /** 70 % of the premium. */
    byRateCents: number;
    /** The ceiling for the area. */
    capCents: number;
    /** The area is over the first 1000 ha, and only its part is counted. */
    overFirst: boolean;
}

/** Rounded DOWN at every step: «до» is never shown as more than it is. */
export function stateAid(premiumCents: number, areaDca: number): StateAid | null {
    if (!Number.isSafeInteger(premiumCents) || premiumCents <= 0) return null;
    if (!Number.isFinite(areaDca) || areaDca <= 0 || areaDca > MAX_AREA_DCA) return null;
    // Three decimals of a decare are square metres, so the area is whole here.
    const squareMetres = Math.round(areaDca * 1_000);
    const first = STATE_AID.firstDca * 1_000;
    const overFirst = squareMetres > first;
    // A larger policy counts with the share of those hectares (owner, 28 December 2026).
    const counted = overFirst ? Math.floor(premiumCents * (first / squareMetres)) : premiumCents;
    const byRateCents = Math.floor((counted * STATE_AID.rateBp) / 10_000);
    const capCents = Math.floor((STATE_AID.capCentsPerHa * Math.min(squareMetres, first)) / 10_000);
    return { aidCents: Math.min(byRateCents, capCents), byRateCents, capCents, overFirst };
}
