/**
 * Which dangers a crop can be insured against, with what, and until when.
 *
 * The rules of the insurer's General Conditions valid from 1 August 2026:
 * clause 1 item 3 (what goes only together), clause 2 item 2 (which crops) and
 * clause 3 item 3 (the last day to ask). The website, the request and the phone
 * all read them from here; the phone through `GET /insurance/products`.
 *
 * Two are the insurer's answers of 27 December 2026, and not its print: late
 * frost is for every crop, and its last day is 15 March for a spring crop and
 * 30 November for an autumn one. Clause 2 names it for winter crops alone.
 *
 * Hail is not a choice: it is the base of every policy.
 */
import type { InsuranceProduct, InsuranceSeason } from './products';

export const INSURANCE_COVER_KEYS = ['fire', 'storm', 'frost', 'lateFrost', 'drought', 'resowing'] as const;
export type InsuranceCoverKey = (typeof INSURANCE_COVER_KEYS)[number];

/** The part of the insured sum the farm carries itself, in percent. */
export const DEDUCTIBLES = [0, 10, 15] as const;
export type DeductiblePct = (typeof DEDUCTIBLES)[number];

export interface CoverRule {
    readonly key: InsuranceCoverKey;
    /** Taken together with these, always. */
    readonly includes: readonly InsuranceCoverKey[];
    /** `MM-DD`. Null: one month before the harvest. */
    readonly lastDay: string | null;
}

export function coversFor(product: InsuranceProduct, season: InsuranceSeason): readonly CoverRule[] {
    if (product.kind !== 'crop') return [];
    const autumn = season === 'autumn';
    const together = autumn && product.winterCrop === true;
    const rules: CoverRule[] = [
        { key: 'fire', includes: [], lastDay: null },
        { key: 'storm', includes: [], lastDay: '04-30' },
        { key: 'frost', includes: together ? ['lateFrost'] : [], lastDay: autumn ? '11-30' : '04-30' },
        { key: 'lateFrost', includes: together ? ['frost'] : [], lastDay: autumn ? '11-30' : '03-15' },
    ];
    if (product.drought) rules.push({ key: 'drought', includes: ['storm', 'fire'], lastDay: '04-15' });
    // Autumn: only winter rape and the winter cereals.
    if (!autumn || together) {
        rules.push({
            key: 'resowing',
            includes: ['frost', 'lateFrost', 'storm', 'fire'],
            lastDay: !autumn ? '03-31' : product.key === 'rapeseed' ? '08-31' : '09-30',
        });
    }
    return rules;
}

/**
 * The last day of a cover for the harvest somebody asks about on `today`: the
 * earliest of its own and of what it brings along, since they go together.
 *
 * An autumn crop's year starts in July: its August to November days are of that
 * year, the spring ones of the next. A spring crop's starts in September, when
 * the one of this year is in.
 */
export function lastDayFor(
    rules: readonly CoverRule[],
    key: InsuranceCoverKey,
    season: InsuranceSeason,
    today: string,
): string | null {
    const together = withIncluded(rules, [key]);
    const days = rules.flatMap(({ key: one, lastDay }) =>
        lastDay !== null && together.includes(one) ? [inYear(lastDay, season, today)] : [],
    );
    return days.sort()[0] ?? null;
}

function inYear(lastDay: string, season: InsuranceSeason, today: string): string {
    const year = Number(today.slice(0, 4));
    const month = Number(today.slice(5, 7));
    if (season === 'spring') return `${month >= 9 ? year + 1 : year}-${lastDay}`;
    const sown = month >= 7 ? year : year - 1;
    return `${Number(lastDay.slice(0, 2)) >= 7 ? sown : sown + 1}-${lastDay}`;
}

/** `picked` with everything it brings along, in the order of the rules. */
export function withIncluded(rules: readonly CoverRule[], picked: readonly InsuranceCoverKey[]): InsuranceCoverKey[] {
    const all = new Set(picked);
    // A cover's own list is complete, so one pass is enough.
    for (const rule of rules) if (picked.includes(rule.key)) rule.includes.forEach((key) => all.add(key));
    return rules.map((rule) => rule.key).filter((key) => all.has(key));
}

/** `picked` after one is pressed: adding brings its own, removing takes those that need it. */
export function toggleCover(
    rules: readonly CoverRule[],
    picked: readonly InsuranceCoverKey[],
    key: InsuranceCoverKey,
): InsuranceCoverKey[] {
    if (!picked.includes(key)) return withIncluded(rules, [...picked, key]);
    const needing = rules.filter((rule) => rule.includes.includes(key)).map((rule) => rule.key);
    return picked.filter((one) => one !== key && !needing.includes(one));
}

/** What the insurer's own pages are, for a person to read before they ask. */
export const INSURER_DOCUMENTS = [
    { key: 'productPage', url: 'https://www.agrozastrahovane.bg/produkti/agrar-basis/' },
    { key: 'productSheet', url: 'https://ik.imagekit.io/hagel/assets_bg/2026/09/AZ_IPID_BG_AgrarBasis_2027_1.3.pdf' },
    { key: 'conditions', url: 'https://ik.imagekit.io/hagel/assets_bg/2026/09/Obshti_uslovia_AZ.pdf' },
    { key: 'claim', url: 'https://www.agrozastrahovane.bg/uvedomleniezashteta/' },
] as const;

/** The sections of «За застраховката», in order. */
export const INSURANCE_FACTS = ['wholeCrop', 'sum', 'deductible', 'notPaid', 'starts', 'winter', 'claim', 'subsidy'] as const;
