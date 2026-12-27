/**
 * The insurer's rules, against its General Conditions valid from 1 August 2026.
 * Each expectation is a sentence of theirs, not a reading of `cover.ts`. Who can
 * have late frost, and until when, is their answer of 27 December 2026.
 */
import {
    coversFor,
    getProduct,
    INSURED_CROPS,
    lastDayFor,
    toggleCover,
    withIncluded,
    type InsuranceProductKey,
    type InsuranceSeason,
} from '@/lib/insurance';

const rules = (key: InsuranceProductKey, season: InsuranceSeason) => coversFor(getProduct(key)!, season);
const day = (key: InsuranceProductKey, season: InsuranceSeason, cover: string, today: string) =>
    lastDayFor(rules(key, season), cover as never, season, today);

describe('which risk goes with which crop', () => {
    it('drought is for grain maize alone', () => {
        const dry = INSURED_CROPS.filter((p) => p.seasons!.some((s) => coversFor(p, s).some((r) => r.key === 'drought')));
        expect(dry.map((p) => p.key)).toEqual(['maize']);
    });

    it('late frost is for every crop, in both sowings', () => {
        const without = INSURED_CROPS.flatMap((p) => p.seasons!
            .filter((s) => !coversFor(p, s).some((r) => r.key === 'lateFrost')).map((s) => `${p.key} ${s}`));
        expect(without).toEqual([]);
    });

    it('it goes only with the frost for the autumn cereals and rapeseed that are listed', () => {
        const tied = INSURED_CROPS.flatMap((p) => p.seasons!
            .filter((s) => withIncluded(coversFor(p, s), ['lateFrost']).includes('frost')).map((s) => `${p.key} ${s}`));
        expect(tied.sort()).toEqual(
            ['barley', 'einkorn', 'oats', 'rapeseed', 'rye', 'spelt', 'triticale', 'wheat'].map((key) => `${key} autumn`),
        );
    });

    it('a danger by itself carries no choice', () => {
        expect(coversFor(getProduct('hail')!, 'autumn')).toEqual([]);
    });
});

describe('what goes only together', () => {
    it.each<[InsuranceProductKey, InsuranceSeason, string, string[]]>([
        ['wheat', 'autumn', 'frost', ['frost', 'lateFrost']],
        ['wheat', 'autumn', 'lateFrost', ['frost', 'lateFrost']],
        ['maize', 'spring', 'drought', ['fire', 'storm', 'drought']],
        ['maize', 'spring', 'resowing', ['fire', 'storm', 'frost', 'lateFrost', 'resowing']],
        ['maize', 'spring', 'lateFrost', ['lateFrost']],
        ['rapeseed', 'autumn', 'resowing', ['fire', 'storm', 'frost', 'lateFrost', 'resowing']],
        ['sunflower', 'spring', 'fire', ['fire']],
    ])('%s, %s: %s', (crop, season, picked, all) => {
        expect(withIncluded(rules(crop, season), [picked as never])).toEqual(all);
    });

    it('every list is complete: what a cover brings, brings nothing more', () => {
        for (const crop of INSURED_CROPS) {
            for (const season of crop.seasons!) {
                const all = coversFor(crop, season);
                for (const rule of all) {
                    const once = withIncluded(all, [rule.key]);
                    expect(withIncluded(all, once)).toEqual(once);
                }
            }
        }
    });

    it('taking one out takes out what needs it, and leaves the rest', () => {
        const maize = rules('maize', 'spring');
        expect(toggleCover(maize, ['fire', 'storm', 'drought'], 'fire')).toEqual(['storm']);
        expect(toggleCover(maize, ['fire', 'storm', 'drought'], 'drought')).toEqual(['fire', 'storm']);
    });
});

describe('the last day to ask, for the harvest that is meant', () => {
    it.each<[string, InsuranceProductKey, InsuranceSeason, string, string | null]>([
        // Sown this autumn, asked at the end of December.
        ['2026-12-27', 'wheat', 'autumn', 'frost', '2026-11-30'],
        ['2026-12-27', 'wheat', 'autumn', 'lateFrost', '2026-11-30'],
        ['2026-12-27', 'peas', 'autumn', 'lateFrost', '2026-11-30'],
        ['2026-12-27', 'maize', 'spring', 'lateFrost', '2027-03-15'],
        ['2026-12-27', 'maize', 'spring', 'frost', '2027-04-30'],
        ['2026-12-27', 'wheat', 'autumn', 'storm', '2027-04-30'],
        ['2026-12-27', 'maize', 'spring', 'drought', '2027-04-15'],
        // Its own day is 31 March, and the late frost in it closes before that.
        ['2026-12-27', 'maize', 'spring', 'resowing', '2027-03-15'],
        // The same crops in the spring of the harvest.
        ['2027-04-20', 'wheat', 'autumn', 'storm', '2027-04-30'],
        ['2027-04-20', 'maize', 'spring', 'drought', '2027-04-15'],
        // Before the next sowing.
        ['2027-08-05', 'rapeseed', 'autumn', 'resowing', '2027-08-31'],
        ['2027-08-05', 'wheat', 'autumn', 'resowing', '2027-09-30'],
        ['2027-08-05', 'wheat', 'autumn', 'fire', null],
    ])('%s: %s, %s, %s', (today, crop, season, cover, expected) => {
        expect(day(crop, season, cover, today)).toBe(expected);
    });
});
