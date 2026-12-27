/** What the state gives back of the premium: Наредба № 2 от 2025 г., чл. 5 and 7. */
import { INSURED_CROPS, MAX_AREA_DCA, MAX_SUM_INSURED_CENTS, STATE_AID, STATE_AID_FACTS, stateAid } from '@/lib/insurance';
import bg from '../../../messages/bg/app.json';
import en from '../../../messages/en/app.json';

it.each([
    // premium, dca, aid, by rate, ceiling
    ['the rate decides', 30_000, 100, 21_000, 21_000, 38_650],
    ['the ceiling decides', 80_000, 100, 38_650, 56_000, 38_650],
    ['a part of a cent is never given', 1_001, 12.345, 700, 700, 4_771],
    ['exactly at both', 5_521_429, 10_000, 3_865_000, 3_865_000, 3_865_000],
])('%s', (_, premium, dca, aidCents, byRateCents, capCents) => {
    expect(stateAid(premium, dca)).toEqual({ aidCents, byRateCents, capCents, overFirst: false });
});

it('counts the first 1000 ha only, with their share of the premium', () => {
    expect(stateAid(2_000_000, 20_000)).toEqual({
        aidCents: 700_000,
        byRateCents: 700_000,
        capCents: 3_865_000,
        overFirst: true,
    });
});

it('refuses what is not a premium or an area, and stays whole at the largest', () => {
    for (const [premium, dca] of [[0, 100], [-1, 100], [10.5, 100], [NaN, 100], [100, 0], [100, NaN], [100, MAX_AREA_DCA + 1]]) {
        expect(stateAid(premium, dca)).toBeNull();
    }
    const most = stateAid(MAX_SUM_INSURED_CENTS, MAX_AREA_DCA);
    expect(Number.isSafeInteger(most?.byRateCents) && Number.isSafeInteger(most?.capCents)).toBe(true);
});

it('is calculated only for what is a cereal or an oilseed beyond doubt', () => {
    const of = (group: string) => INSURED_CROPS.filter((crop) => crop.aid === group).map((crop) => crop.key);
    expect(of('cereals')).toEqual([
        'wheat', 'barley', 'maize', 'rye', 'triticale', 'oats', 'einkorn', 'spelt', 'emmer', 'sorghum', 'millet',
    ]);
    expect(of('oilseeds')).toEqual(['sunflower', 'rapeseed', 'poppy', 'mustard', 'oilRadish']);
    for (const key of ['soybean', 'peas', 'potatoes', 'sugarBeet', 'maizeSilage', 'cerealMix', 'amaranth']) {
        expect(INSURED_CROPS.find((crop) => crop.key === key)).not.toHaveProperty('aid');
    }
});

it('is told with the same numbers it is calculated with', () => {
    const texts = [bg.insurance.stateAid, en.insurance.stateAid];
    for (const [text, ceiling] of [[texts[0], '38,65'], [texts[1], '38.65']] as const) {
        expect(text.facts.amount.text).toContain(`${STATE_AID.rateBp / 100}%`);
        expect(text.facts.amount.text).toContain(ceiling);
        expect(Object.keys(text.facts)).toEqual([...STATE_AID_FACTS]);
    }
    expect(STATE_AID.capCentsPerHa).toBe(3865);
});
