/**
 * A dose in an answer must be in a passage the answer cites (owner decision
 * 2026-12-24). Pure.
 */
import { checkAnswerSupport, citedSourceNumbers, statedFigures } from '@/app-layer/ai/safety/answer-support';
import { classifyAdvisoryIntent } from '@/app-layer/ai/safety/classify-intent';
import { statesDose } from '@/app-layer/ai/safety/prescriptions';

const src = (...texts: string[]) => texts.map((text) => ({ text }));

describe('checkAnswerSupport — supported', () => {
    it.each([
        // The same figure, written another way.
        ['Сложете 300 мл/дка [1].', 'Нормата е 300 мл/дка.'],
        ['Сложете 0,3 л/дка [1].', 'Нормата е 300 мл/дка.'],
        ['Apply 3 l/ha [1].', 'Нормата е 300 мл/дка.'],
        ['На декар са нужни 300 мл [1].', 'Нормата е 300 мл/дка.'],
        ['Сложете 300 милилитра препарат на декар [1].', 'Нормата е 300 мл/дка.'],
        ['Сложете 200-300 мл/дка [1].', 'Между 200 и 300 мл на декар.'],
        ['Сложете от 200 до 300 мл/дка [1].', 'Норма 200–300 мл/дка.'],
        ['Нужни са два литра на хектар [1].', '2 л/ха'],
        ['200 мл на 100 л вода [1].', 'Разтворете 200 мл на 100 л вода.'],
        ['Използвайте 0,3% разтвор [1].', 'Концентрация 0,3 %.'],
        ['Внесете 1 200 г/дка [1].', '1200 г/дка'],
        ['Внесете 3 тона на декар оборски тор [1].', 'По 3 т/дка оборски тор.'],
        // A square metre is a thousandth of a decare.
        ['Внесете 30 г/м² [1].', 'Нормата е 30 кг/дка.'],
        ['Внесете 30 кг/дка [1].', '30 грама на квадратен метър'],
        ['На кв. м са нужни 30 г [1].', '30 г/м²'],
        // Numbers in words, short forms and sums included.
        ['Пръскайте с осемстотин милилитра на декар [1].', '0,8 л/дка'],
        ['Пръскайте със сто и петдесет милилитра на декар [1].', '150 мл/дка'],
        ['Карантинният срок е двайсет и един дни [1].', 'Карантинен срок 21 дни.'],
        ['Re-entry is after twenty-one days [1].', 'Повторно влизане: 21 дни'],
        // Spoons, drops, tablets; a mix's strength.
        ['Сложете 2 супени лъжици на 10 л вода [1].', 'Две супени лъжици на 10 литра вода.'],
        ['Използвайте 1% бордолезова смес [1].', 'Бордолезова смес 1%.'],
        // Waiting periods, in any unit.
        ['Карантинният срок е 14 календарни дни [1].', 'Карантинен срок: 14 дни.'],
        ['Карантинният срок е триесе дни [1].', 'Изчакайте триесе дни.'],
        ['Карантинният срок е 14 дни [1].', 'Изчакайте две седмици преди жътва.'],
        ['Влизайте след 48 часа [1].', 'Повторно влизане: след 2 дни.'],
        ['Изчакайте 2-3 седмици [1].', 'Влиза се след две до три седмици.'],
        ['Изчакайте два или три дни [1].', '2–3 дни'],
        ['The pre-harvest interval is 7 days [1].', 'PHI: 7'],
        // Numbers that are not doses are not looked for.
        ['Пръска се във фаза 39 при 12-25 °C и влажност 60% [1].', 'Флаговият лист.'],
        ['Паднаха 20 л/м² през 2026 г. [1]', 'Флаговият лист.'],
        ['Следвайте етикета на продукта [1].', 'Флаговият лист.'],
        ['Нормата в л/ха е на етикета [1].', 'Флаговият лист.'],
        ['Карантинният срок се брои в календарни дни [1].', 'Флаговият лист.'],
        ['Кампанията 2025-2026 г. е открита [1].', 'Кампанията 2025/2026 г. е открита.'],
    ])('%s', (answer, passage) => {
        expect(checkAnswerSupport(answer, src(passage))).toBeNull();
    });
});

describe('checkAnswerSupport — refused', () => {
    it.each([
        ['another number', 'Пръскайте с 900 мл/дка [1].', 'Нормата е 300 мл/дка.'],
        ['no number in the passage', 'Пръскайте с 900 мл/дка [1].', 'Братенето започва във фаза 21.'],
        ['ten times more: the area differs', 'Сложете 3 л/дка [1].', 'Нормата е 3 л/ха.'],
        ['the passage does not say per what', 'Сложете 300 мл/дка [1].', 'Опаковка от 300 мл.'],
        ['one end of the range is invented', 'Сложете 300-900 мл/дка [1].', 'Нормата е 300 мл/дка.'],
        ['the second figure is invented', 'Сложете 300 мл/дка, а при засушаване 500 мл/дка [1].', '300 мл/дка'],
        ['another concentration', 'Използвайте 2% разтвор [1].', '0,3% разтвор'],
        ['in words', 'Сложете два литра на хектар [1].', '3 л/ха'],
        ['a number that cannot be read', 'Сложете 2 хиляди грама на хектар [1].', '100 г/ха'],
        ['a shorter waiting period', 'Карантинният срок е 7 дни [1].', 'Карантинен срок 14 дни.'],
        ['a period with no unit', 'Карантинен срок: 7 [1].', 'Карантинен срок: 14 дни.'],
        ['per square metre, and nothing in the passage', 'Преди цъфтеж внесете 30 г/м² амониева селитра [1].', 'Доматите се подхранват преди цъфтеж.'],
        ['per square metre, ten times more', 'Дозата е 90 г/м² [1].', 'Дозата е 9 г/м².'],
        ['per square metre in words', 'Сложете 50 грама на квадратен метър [1].', 'Доматите се подхранват.'],
        ['kilograms per square metre', 'Сложете 4 кг на кв. м [1].', 'Доматите се подхранват.'],
        ['rain beside a dose does not make the area unclear', 'При 20 л/м² дъжд на декар са нужни 300 мл [1].', '300 мл/ха, при 20 л/м² дъжд'],
        ['twenty, short form', 'Карантинният срок е двайсет дни [1].', 'Братене.'],
        ['eleven', 'Карантинният срок е единадесет дни [1].', 'Братене.'],
        ['calendar days', 'Карантинният срок е 14 календарни дни [1].', 'Братене.'],
        ['a number word nobody listed', 'Карантинният срок е триесе дни [1].', 'Карантинен срок 14 дни.'],
        ['an unknown word before a rate', 'Сложете кусур литра на хектар [1].', '3 л/ха'],
        ['eight hundred', 'Пръскайте с осемстотин милилитра на декар [1].', 'Братене.'],
        ['the strength of a mix', 'Използвайте 1% бордолезова смес [1].', 'Братене.'],
        ['a second strength', 'Използвайте 0,3% разтвор, а при нападение 2% разтвор [1].', '0,3% разтвор'],
        ['drops', 'Сложете 20 капки на литър [1].', 'Братене.'],
        ['tablets', 'Сложете 2 таблетки в пръскачка [1].', 'Братене.'],
        ['spoons', 'Сложете 2 супени лъжици на 10 л вода [1].', 'Разтворете в 10 л вода.'],
        ['hyphenated', 'Спазвайте 7-дневен срок [1].', 'Срок 14 дни.'],
    ])('%s', (_why, answer, passage) => {
        expect(checkAnswerSupport(answer, src(passage))).toBe('unsupported-figure');
    });

    it('the figure must be in a CITED passage, not in any retrieved one', () => {
        const sources = src('300 мл/дка', 'Братенето започва във фаза 21.');
        expect(checkAnswerSupport('Сложете 300 мл/дка [2].', sources)).toBe('unsupported-figure');
        expect(checkAnswerSupport('Сложете 300 мл/дка [1].', sources)).toBeNull();
        expect(checkAnswerSupport('Сложете 300 мл/дка [1, 2].', sources)).toBeNull();
    });

    it('no citation, or one that names no source, is uncited', () => {
        expect(checkAnswerSupport('Следвайте етикета.', src('x'))).toBe('uncited');
        expect(checkAnswerSupport('Следвайте етикета [4].', src('x'))).toBe('uncited');
        expect(checkAnswerSupport('Следвайте етикета [0].', src('x'))).toBe('uncited');
    });
});

describe('statedFigures', () => {
    it.each([
        ['Сложете 300 мл/дка.', 1, 0],
        ['Карантинният срок е 14 дни.', 0, 1],
        ['Добивът е 520 кг/дка.', 0, 0],
        ['Average yield is 520 kg/ha.', 0, 0],
        ['За по-висок добив внесете 20 кг/дка карбамид.', 1, 0],
        ['Обхождайте блока на 7 дни.', 0, 0],
        ['Пшеницата е във фаза 39.', 0, 0],
        ['Внесете 30 г/м².', 1, 0],
        ['Добивът е 8 кг/м².', 0, 0],
        ['Паднаха 20 л/м² дъжд.', 0, 0],
        // Years, one or two, are not grams; a range of grams is.
        ['Кампанията 2025-2026 г. е открита.', 0, 0],
        ['През 2024 и 2025 г. беше сухо.', 0, 0],
        ['На 22.12.2026 г. вятърът е силен.', 0, 0],
        ['Внесете 1950-2050 г/ха.', 2, 0],
        ['Внесете 1500-2000 г.', 2, 0],
    ])('%s', (text, doses, waitingPeriods) => {
        expect(statedFigures(text)).toEqual({ doses, waitingPeriods });
    });
});

it('citedSourceNumbers reads [1], [2][3], [4, 5] and ranges, up to the last source', () => {
    expect([...citedSourceNumbers('а [1] б [2][3] в [4, 5] г (6)', 9)]).toEqual([1, 2, 3, 4, 5]);
    expect([...citedSourceNumbers('а [1-3] б [5–6, 8]', 9)]).toEqual([1, 2, 3, 5, 6, 8]);
    expect([...citedSourceNumbers('а [0-999]', 3)]).toEqual([1, 2, 3]);
});
it('a range cites every source in it', () => {
    expect(checkAnswerSupport('Дозата е 300 мл/дка [1-2].', src('Братене.', '300 мл/дка'))).toBeNull();
    expect(checkAnswerSupport('Дозата е 300 мл/дка [1-2].', src('Братене.', 'Братене.', '300 мл/дка'))).toBe('unsupported-figure');
});

/**
 * These run synchronously in the web process on text a model wrote. A pattern
 * with two ways to read a colon froze it: forty colons after «Добив» took forty
 * seconds. The lengths grow, so a pattern that blows up fails at a short one
 * instead of hanging the suite.
 */
describe('no text makes a pattern blow up', () => {
    const runs = [':', ',', ': ', ', ', '-', '–', 'А-', '1 ', '9,', '% ', '[1,', 'сто и ', 'добив:', 'разтвор ', 'на декар ', 'л/'];
    it.each(['Добив ', 'Карантинен срок ', '5 мл ', ''])('after «%s»', (start) => {
        for (const run of runs) {
            for (let length = 16; length <= 2000; length = Math.ceil(length * 1.15)) {
                const text = `${start}${run.repeat(Math.ceil(length / run.length))}x`;
                const began = performance.now();
                statedFigures(text);
                statesDose(text);
                classifyAdvisoryIntent(text);
                checkAnswerSupport(`${text} [1]`, src(text));
                const ms = performance.now() - began;
                if (ms > 1000) throw new Error(`${JSON.stringify(run)}, ${length} characters, took ${Math.round(ms)} ms`);
            }
        }
    });
});
