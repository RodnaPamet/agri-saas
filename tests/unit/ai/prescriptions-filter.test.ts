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
    // Rates per area, with or without digits (recheck of 63ec90d8).
    'Нормата е 2000 г/ха.',
    'Внесете 2000 г на хектар.',
    '1900 г/ха',
    'Сложете два литра на хектар.',
    'двеста грама на декар',
    '½ л на декар',
    'two litres per hectare',
    'Сложете две капачки в пръскачката.',
    'Пръскайте с 0,3 л/м² разтвор.',
    // Per square metre only LITRES are rain (2026-12-24).
    'Внесете 30 г/м² карбамид.',
    'Сложете 50 грама на квадратен метър.',
    'По 5 мл/м² са достатъчни.',
    // Numbers in words, and units without a scale.
    'Сложете осемстотин милилитра.',
    'Използвайте 1% бордолезова смес.',
    'Сложете 20 капки на литър.',
    'Разтворете две таблетки в пръскачката.',
    'Сложете 2 супени лъжици.',
    'Внесете 1500-2000 г.',
    // An abbreviation's dot (second recheck): RATE must see past it, and the
    // year exception must not take «2000 г.» before «на хектар» for a year.
    'Нужни са 2000 г. на хектар.',
    'Нормата е 1900 г. / ха.',
    'Слагат се 150 мл. на дка.',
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
    'Добавете прилепител към фунгицида.',
    'Използвайте комбинация от фунгицид и инсектицид.',
    'Карантинният срок е 14 дни.',
    'Спазвайте карантина от 21 дни.',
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
    'Паднаха 20 л/кв.м.',
    'Паднаха 20 л на м².',
    'Паднаха 20 литра дъжд на квадратен метър.',
    'Вятър, комбиниран с дъжд, отнася препарата.',
    'При влажност 35% капките от препарата изсъхват бързо.',
    'Влажността е 92%.',
    'Wind of 28 km/h and 92% humidity.',
    'Средната температура е 18 °C.',
    'На 22.12.2026 г. вятърът е силен.',
    'През 2026 г. пролетта беше суха.',
    'Зимата на 2025-2026 г. беше мека.',
    'A drop in temperature is expected.',
    'Препаратът ще се отмие от дъжда.',
];

describe('«Обясни» (statesPrescription)', () => {
    it.each(PRESCRIBES)('refuses %s', (s) => {
        expect(statesPrescription(s)).toBe(true);
    });
    it.each(WEATHER)('lets through %s', (s) => {
        expect(statesPrescription(s)).toBe(false);
    });
    it.each([
        'Нужни са 2000 г. на хектар.',
        'Нормата е 1900 г. / ха.',
        'Слагат се 150 мл. на дка.',
    ])('drops «%s» whole when it reaches the filter through the sentence splitter', (dose) => {
        // Split after «г.» it would become «… 2000 г.» (a year) + «на хектар.»
        // (no amount), and both halves would pass.
        const kept = 'Вятърът е 28 км/ч. През 2026 г. пролетта беше суха.';
        expect(withoutPrescriptions(`${kept} ${dose} Паднаха 20 л/м².`, statesPrescription)).toEqual({
            text: `${kept} Паднаха 20 л/м².`,
            dropped: 1,
        });
    });

    it('drops only the prescribing sentence from a paragraph', () => {
        const kept = 'Вятърът е 28 км/ч. Паднаха 20 л/м² дъжд.';
        expect(withoutPrescriptions(`${kept} Пръскайте с 200 мл на 100 л вода.`, statesPrescription)).toEqual({
            text: kept,
            dropped: 1,
        });
    });
});

describe('«Обясни» with the facts it sent: a percentage must be one of them', () => {
    const facts = { percents: [35, 91.6] };
    it.each(['При влажност 35% капките от препарата изсъхват бързо.', 'Влажността ще е 92%.'])('lets through %s', (s) => {
        expect(statesPrescription(s, facts)).toBe(false);
    });
    it.each(['Влажността ще е 80%.', 'Използвайте 2% от препарата.', 'Около 30% от листата ще пострадат.'])(
        'refuses %s',
        (s) => {
            expect(statesPrescription(s, facts)).toBe(true);
        },
    );
});

/** The live photo hint names plant-health facts that must reach the farmer. */
const PHOTO_HINT_PASSES = [
    'Златисто пожълтяване (карантинна болест).',
    'При съмнение за карантинен вредител се обадете в БАБХ.',
    'Около 30% от листата са засегнати.',
    'При влажност 35% капките от препарата изсъхват бързо.',
    'Петната по листата приличат на мана.',
];

describe('the photo hint (isPrescriptive) is never less strict', () => {
    it.each(PHOTO_HINT_PASSES)('still shows %s', (s) => {
        expect(isPrescriptive(s)).toBe(false);
    });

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
