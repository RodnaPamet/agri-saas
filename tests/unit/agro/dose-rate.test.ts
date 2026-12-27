/** Doses made comparable (#3901): what is said, and what is stored. */
import { doseRate, isFarFrom } from '@/lib/agro/dose-rate';

const per = (value: number, unit: string) => doseRate(value, unit)?.perDecare ?? null;

it.each([
    [200, 'мл/дка', 200], [0.2, 'л/дка', 200], [2, 'l-per-ha', 200], [2, 'л/ха', 200], [20, 'ml-per-dca', 20],
    [3.5, 'гр/дка', 3.5], [3.5, 'г. / дка', 3.5], [25, 'кг на декар', 25_000], [250, 'kg-per-ha', 25_000],
])('%s %s', (value, unit, expected) => expect(per(value, unit)).toBeCloseTo(expected, 6));

it.each(['мл', 'бр/дка', 'л/т', '', 'л/дка/час', 'дка'])('«%s» is no rate over an area', (unit) => expect(doseRate(5, unit)).toBeNull());

it('nothing, or less, is no dose', () => {
    expect([doseRate(0, 'л/дка'), doseRate(-1, 'л/дка'), doseRate(NaN, 'л/дка')]).toEqual([null, null, null]);
});

it('four times is far, three is a farmer\'s choice, and litres are not kilograms', () => {
    const usual = doseRate(20, 'мл/дка')!;
    expect(isFarFrom(doseRate(200, 'мл/дка')!, usual)).toBe(true);
    expect(isFarFrom(doseRate(2, 'мл/дка')!, usual)).toBe(true);
    expect(isFarFrom(doseRate(60, 'мл/дка')!, usual)).toBe(false);
    expect(isFarFrom(doseRate(20, 'г/дка')!, usual)).toBeNull();
});
