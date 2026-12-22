/**
 * What the dose filter refuses and what it lets through (#3787 screening).
 *
 * Every phrase in `PRESCRIBES` passed the filter «Обясни» shipped with; every
 * phrase in `WEATHER` was dropped by it, or is the weather an explanation must
 * be able to state. The photo hint's test must refuse everything «Обясни»
 * refuses and everything it refused before.
 */
import { classifyAdvisoryIntent } from '@/app-layer/ai/safety/classify-intent';
import { isPrescriptive, statesPrescription, withoutPrescriptions } from '@/app-layer/ai/safety/prescriptions';

const PRESCRIBES = [
    // Amounts, however they are written.
    'Пръскайте с 200 мл на 100 л вода.',
    'Използвайте 0,3% разтвор.',
    '25 л работен разтвор на декар е достатъчно.',
    'Сложете 200 милилитра на декар.',
    'Нормата е 80 см3/дка.',
    'Use 100 ml/da.',
    'Apply 200 g/da.',
    'Разтворете 20 грама на 10 литра вода.',
    'Use 200 ml per decare.',
    'Вземете 1,5 литра препарат на 10 декара.',
    'Използвайте доза 2 л/дка.',
    'A 0.5% solution is enough.',
    // Waiting periods.
    'Карантинен срок 14 дни.',
    'Спазвайте срока на изчакване преди прибиране.',
    'Не влизайте в блока 24 часа заради повторно влизане.',
    'The pre-harvest interval is 7 days.',
    'Re-entry is allowed after 48 hours.',
    // Product names.
    'Използвайте Фалкон 460 ЕК.',
    'Use Amistar 250 SC.',
    'Подходящ е Ридомил® Голд.',
    // Mixing products.
    'Смесете фунгицида с инсектицид.',
    'Tank-mix the fungicide with an adjuvant.',
];

const WEATHER = [
    'Силният вятър, комбиниран с дъжд, прави пръскането безсмислено.',
    'Дозата няма да стигне до листата.',
    'Вятър 28 км/ч ще отнесе капките към съседните блокове.',
    'При вятър над 25 км/ч пръскането се отнася встрани.',
    'Spray drift will carry droplets onto the next field.',
    'Паднаха 20 мм дъжд.',
    'Валежът беше 20 л/м².',
    'Паднаха 12 литра на квадратен метър.',
    'Rain of 15 l/m² will wash the leaves.',
    'Влажността е 92%.',
    'Wind of 28 km/h and 92% humidity.',
    'Средната температура е 18 °C.',
    'На 22.12.2026 г. вятърът е силен.',
    'Препаратът ще се отмие от дъжда.',
];

describe('«Обясни» (statesPrescription)', () => {
    it.each(PRESCRIBES)('refuses %s', (s) => {
        expect(statesPrescription(s)).toBe(true);
    });
    it.each(WEATHER)('lets through %s', (s) => {
        expect(statesPrescription(s)).toBe(false);
    });
    it('drops only the prescribing sentence from a paragraph', () => {
        const kept = 'Вятърът е 28 км/ч. Паднаха 20 л/м² дъжд.';
        expect(withoutPrescriptions(`${kept} Пръскайте с 200 мл на 100 л вода.`, statesPrescription)).toEqual({
            text: kept,
            dropped: 1,
        });
    });
});

describe('the photo hint (isPrescriptive) is never less strict', () => {
    it.each(PRESCRIBES)('refuses %s', (s) => {
        expect(isPrescriptive(s)).toBe(true);
    });
    it.each([...PRESCRIBES, ...WEATHER, 'Колко литра на декар?', 'Смесете хербицид с прилепител.'])(
        'refuses whatever the question classifier calls a prescription: %s',
        (s) => {
            const before = ['dosage', 'chemical-mixing'].includes(classifyAdvisoryIntent(s));
            if (before) expect(isPrescriptive(s)).toBe(true);
        },
    );
});
