/**
 * A dose in an answer must be in a passage the answer cites (owner decision
 * 2026-12-24). Pure.
 */
import { checkAnswerSupport, citedSourceNumbers, statedFigures } from '@/app-layer/ai/safety/answer-support';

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
        // Waiting periods, in any unit.
        ['Карантинният срок е 14 дни [1].', 'Изчакайте две седмици преди жътва.'],
        ['Влизайте след 48 часа [1].', 'Повторно влизане: след 2 дни.'],
        ['Изчакайте 2-3 седмици [1].', 'Влиза се след две до три седмици.'],
        ['Изчакайте два или три дни [1].', '2–3 дни'],
        ['The pre-harvest interval is 7 days [1].', 'PHI: 7'],
        // Numbers that are not doses are not looked for.
        ['Пръска се във фаза 39 при 12-25 °C и влажност 60% [1].', 'Флаговият лист.'],
        ['Паднаха 20 л/м² през 2026 г. [1]', 'Флаговият лист.'],
        ['Следвайте етикета на продукта [1].', 'Флаговият лист.'],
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
    ])('%s', (text, doses, waitingPeriods) => {
        expect(statedFigures(text)).toEqual({ doses, waitingPeriods });
    });
});

it('citedSourceNumbers reads [1], [2][3] and [4, 5]', () => {
    expect([...citedSourceNumbers('а [1] б [2][3] в [4, 5] г (6)')]).toEqual([1, 2, 3, 4, 5]);
});
