/**
 * A dose in an answer must be in a passage the answer cites (owner decision
 * 2026-12-24). Pure.
 */
import { checkAnswerSupport, citedSourceNumbers, statedFigures } from '@/app-layer/ai/safety/answer-support';
import { classifyAdvisoryIntent } from '@/app-layer/ai/safety/classify-intent';
import { guardKnowledgeAnswer } from '@/app-layer/ai/safety/knowledge-guard';
import { statesDose } from '@/app-layer/ai/safety/prescriptions';
import type { RetrievedChunk } from '@/app-layer/ai/rag/retrieve';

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

/**
 * One rate written every way it is written, on both sides (2026-12-25). «На 10
 * декара са нужни 300 мл» is 30 мл/дка, and was read as 300: tenfold. Every
 * wording in a group must support every other, and none may support the same
 * number at another rate.
 */
describe('what an amount is per: count, side and words', () => {
    const groups: Array<{ same: string[]; not: string[] }> = [
        {
            same: [
                '30 мл/дка.', '300 мл/ха.', '0,3 л/ха.', '30 мл на декар.', 'На декар са нужни 30 мл.', 'На всеки декар по 30 мл.',
                '300 мл на 10 декара.', '300 мл за 10 дка.', '300 мл / 10 дка.', '300 мл на всеки 10 декара.', '300 мл на площ от 10 дка.',
                'На 10 декара са нужни 300 мл.', 'За 10 дка: 300 мл.', 'За площ от 10 дка сложете 300 мл.', 'На всеки 10 дка сложете 300 мл.',
                '300 мл на десет декара.', '300 мл препарат за десет дка.', 'На десет декара са нужни 300 мл.', 'За десетте декара сложете 300 мл.',
                'За 10-те декара сложете 300 мл.', 'На 10 обработваеми декара са нужни 300 мл.', 'На един хектар са нужни 300 мл.', 'На 1 ха: 300 мл.',
                'За двайсет декара са нужни 600 мл.', '600 мл на два хектара.', 'За двайсет и пет декара са нужни 750 мл.', '1,5 л на 50 дка.',
                'На половин хектар са нужни 150 мл.', '300 ml per hectare.', '300 ml per 10 decares.', 'For ten decares use 300 ml.',
                '3 мл на ар.', 'За 5 дка са нужни 150 мл, а за 10 дка 300 мл.', '30 мл/дка, тоест за 10 дка 300 мл.',
            ],
            not: [
                '300 мл/дка.', '300 мл на декар.', 'На декар са нужни 300 мл.', '30 мл/ха.', '30 мл на 10 декара.', 'На десет декара са нужни 30 мл.',
                'За 10 дка са нужни 3 л.', '300 мл на 100 декара.', '300 мл на 5 дка.', '300 мл на 10-20 дка.', 'За десет-дванайсет декара сложете 300 мл.',
                'За десетина декара сложете 300 мл.', 'За моите декари сложете 300 мл.', '300 мл на ар.', '30 мл на растение.', '30 мл на 100 л вода.',
                'За 5 дка са нужни 300 мл, а за 10 дка 600 мл.', '300 ml per decare.', 'For two decares use 300 ml.',
            ],
        },
        {
            same: [
                '2 мл/л вода.', '200 мл на 100 л вода.', '200 мл в 100 литра вода.', '200 мл на сто литра вода.', 'На 100 л вода сложете 200 мл.',
                'В сто литра вода се разтварят 200 мл.', '20 мл на 10 л.', 'На 10 л вода – 20 мл.', '20 мл в 10-литрова пръскачка.', 'На литър вода по 2 мл.',
                '200 ml per 100 litres.', 'In 100 l of water dissolve 200 ml.', '2 кубика на литър вода.',
            ],
            not: ['200 мл на 10 л вода.', 'На 10 л вода сложете 200 мл.', '200 мл на десет литра вода.', '200 мл/дка.', '20 мл на 100 л вода.', '200 мл в резервоара.'],
        },
        {
            same: ['2 кг на тон семена.', '200 г на 100 кг семена.', 'За 100 кг семена са нужни 200 г.', '2 г/кг семена.', '2 кг/т.', 'На един тон семена слагайте 2 кг.'],
            not: ['2 кг на 100 кг семена.', 'За 100 кг семена са нужни 2 кг.', '200 г на тон семена.', '2 кг/дка.', '2 кг на декар семена.'],
        },
        {
            same: ['5 кг на дърво.', '50 кг на 10 дървета.', 'На дърво се слагат 5 кг.', 'На всяко дърво сложете по 5 кг.', '5 kg per tree.'],
            not: ['50 кг на дърво.', '5 кг/дка.', '5 кг на резервоар.', '5 кг на 10 дървета.'],
        },
    ];
    const pairs = groups.flatMap(({ same, not }) => [
        ...same.flatMap((a) => same.map((b) => [a, b, null] as const)),
        ...same.flatMap((a) => not.flatMap((b) => [[a, b, 'unsupported-figure'], [b, a, 'unsupported-figure']] as const)),
    ]);
    it(`${pairs.length} pairs of wordings`, () => {
        const wrong = pairs.filter(([answer, passage, expected]) => checkAnswerSupport(`${answer} [1]`, src(passage)) !== expected);
        expect(wrong).toEqual([]);
    });

    it.each([
        ['Сложете 3 кг на ар [1].', '3 кг/дка'],
        ['Сложете 300 мл на резервоар [1].', '300 мл/дка'],
        ['Use 300 ml per tank [1].', '300 ml per decare'],
        ['Сложете 5 г на саксия [1].', '5 г/м²'],
        ['На растение сложете 3 кг [1].', '3 кг/дка'],
        // The number in words is unread, and the area still counts.
        ['Сложете 2 хиляди грама на хектар [1].', '2 хиляди грама на декар'],
        // Tonnes before their area were not seen at all.
        ['На декар внесете 9 тона оборски тор [1].', 'По 3 т/дка оборски тор.'],
        ['На декар внесете 2000 г [1].', '200 г/дка'],
        // The passage counts its area and the answer leaves the count out.
        ['Дозата е 300 мл [1].', '300 мл на 10 декара'],
        ['Нормата е на декар. Сложете 300 мл [1].', '300 мл/ха'],
    ])('refused: %s from %s', (answer, passage) => {
        expect(checkAnswerSupport(answer, src(passage))).toBe('unsupported-figure');
    });

    it.each([
        // A bare amount states nothing false.
        ['Дозата е 300 мл [1].', '300 мл/дка'],
        // Where and what for are not what it is per.
        ['Сложете 300 мл за пръскане [1].', '300 мл/дка'],
        ['Нанесете 300 мл на листата [1].', '300 мл/дка'],
        ['За овощни дървета нормата е 300 мл [1].', '300 мл/дка'],
        ['Нормата е 300 мл/дка, а за вашите 50 дка са нужни 15 л [1].', '300 мл/дка'],
        ['На декар са нужни 300 мл препарат в 30 л вода [1].', '300 мл/дка с 20–30 л вода на декар'],
        ['Разтворете 300 мл в 30 л вода за един декар [1].', '300 мл/дка, 30 л вода на декар'],
        ['За 50 дка по 300 мл/дка ще ви трябват 15 литра препарат [1].', '300 мл/дка'],
        ['На 100 кг семена се използват 200 мл с 1 л вода [1].', '200 мл на 100 кг семена с 1 л вода'],
        ['Напоете с 50 кубика вода на декар [1].', '50 кубика вода'],
    ])('supported: %s from %s', (answer, passage) => {
        expect(checkAnswerSupport(answer, src(passage))).toBeNull();
    });

    it('an amount with no area is read per the area the question names', () => {
        const ask = (question: string, answer: string, passage: string) => checkAnswerSupport(answer, src(passage), question);
        expect(ask('Колко Фалкон на декар?', 'Нужни са 3 л [1].', '3 л/ха')).toBe('unsupported-figure');
        expect(ask('Колко Фалкон на декар?', 'Нужни са 300 мл [1].', '3 л/ха')).toBeNull();
        expect(ask('Колко Фалкон за 10 декара?', 'Нужни са 3 л [1].', '300 мл/дка')).toBeNull();
        expect(ask('Имам 50 дка. Каква е дозата?', 'Дозата е 300 мл [1].', '300 мл/дка')).toBeNull();
    });
});

describe('strengths and amounts in ordinary forms', () => {
    it.each([
        ['Пръскайте с 20% карбамид [1].', 'Разтвор 2%.'],
        ['Използвайте 5% амониева селитра [1].', 'Братене.'],
        ['Напръскайте листата с 3% [1].', 'Братене.'],
        ['Сложете 50 кубика на декар [1].', '5 мл/дка'],
        ['Сложете петдесет кубика [1].', 'Братене.'],
        ['Разредете 1:100 [1].', 'Разредете 1:1000.'],
        ['Разреждане 1 към 50 [1].', 'Братене.'],
        ['Dilute it 1 to 100 [1].', 'Tillering.'],
        ['Apply 3 lb/acre [1].', '1 lb per acre'],
        ['Use two pounds per acre [1].', 'Tillering.'],
    ])('refused: %s', (answer, passage) => {
        expect(checkAnswerSupport(answer, src(passage))).toBe('unsupported-figure');
        expect(statedFigures(answer).doses).toBeGreaterThan(0);
    });
    it.each([
        ['Пръскайте с 2% карбамид [1].', 'Разтвор на карбамид 2%.'],
        ['Сложете 50 кубика на декар [1].', '50 мл/дка'],
        ['Разредете 1:100 [1].', 'Разреждане 1 към 100.'],
        ['Apply 1 lb per acre [1].', '453.59237 g/acre'],
    ])('supported: %s', (answer, passage) => {
        expect(checkAnswerSupport(answer, src(passage))).toBeNull();
    });
    it.each([
        'Влажността е 60%.', 'Прибира се при 14% влага.', 'Кълняемостта е 95%.', 'Нападнати са 30% от листата.', 'При 80% влажност препаратът съхне бавно.',
        'Зърното е с 14% влажност.', 'Около 20% от препарата се отнася от вятъра.', 'Germination was 95%.', 'Harvest at 14% moisture.',
        'Тор 15:15:15 е балансиран.', 'Сеитбооборотът е в съотношение 2:1.', 'Обходът е в 11:30.', 'Напояването е 50 кубика вода.',
    ])('not a dose: %s', (text) => {
        expect(statedFigures(text).doses).toBe(0);
    });
});

describe('waiting periods, whatever they are called', () => {
    it.each([
        'Изчаквателният период е 7 дни.', 'Изчаквателният срок е 7 дни.', 'Карентният срок е 7 дни.', 'Карентен срок: 7 дни.', 'Карентата е седем дни.',
        'The waiting period is 7 days.', 'Берете 7 дни след пръскането.', 'Не берете 7 дни след третиране.', 'Жънете най-рано 7 дни след пръскане.',
        'Беритбата може да е 7 дни след третирането.', 'Не влизайте в блока 7 дни след пръскането.', 'Пръскайте вечер. Берете след 7 дни.',
        'Изчакайте 7 дни преди жътва.', 'Плодовете се ядат 7 дни след пръскане.', 'Do not pick for 7 days after spraying.', 'Wait 7 days before harvest.',
    ])('%s', (answer) => {
        expect(statedFigures(answer)).toEqual({ doses: 0, waitingPeriods: 1 });
        expect(checkAnswerSupport(`${answer} [1]`, src('Братене.'))).toBe('unsupported-figure');
        expect(checkAnswerSupport(`${answer} [1]`, src('Карантинен срок и повторно влизане: 7 дни.'))).toBeNull();
    });
    it.each([
        'Обхождайте блока на 7 дни.', 'Прибира се 40 дни след изкласяване.', 'Жътвата продължава 10 дни.', 'Повторете пръскането след 7 дни.',
        'Пръска се 3 дни след дъжд.', 'Ечемикът узрява 7 дни преди пшеницата.', 'Бройте въшките 7 дни след третирането.', 'Wheat is harvested 40 days after heading.',
        'Изчакайте 2 дни след дъжд, преди да влезете с машината.', 'Ако пръскате, правете го сутрин; прибирайте 10 дни след зрялост.',
    ])('no waiting period: %s', (answer) => {
        expect(statedFigures(answer).waitingPeriods).toBe(0);
    });

    it.each([
        ['Карантинният срок е 7 дни [1].', 'Повторете пръскането след 7 дни.'],
        ['Повторете пръскането след 7 дни [1].', 'Карантинен срок 7 дни.'],
        ['Карантинният срок е 7 дни [1].', 'Карантинен срок 14 дни, повторете третирането след 7 дни.'],
        ['Карантинният срок е 7 дни [1].', 'Повторете третирането след 7 дни, а карантинният срок е 14 дни.'],
        ['Карантинният срок е 2 дни [1].', 'Карантинен срок 14 дни, повторно влизане след 2 дни.'],
        ['Берете 7 дни след пръскането [1].', 'Поникването е след 7 дни.'],
    ])('another subject: %s from %s', (answer, passage) => {
        expect(checkAnswerSupport(answer, src(passage))).toBe('unsupported-figure');
    });
    it.each([
        ['Карантинният срок е 14 дни [1].', 'Карантинен срок 14 дни, повторете третирането след 7 дни.'],
        ['Повторете след 7 дни [1].', 'Карантинен срок 14 дни, повторете третирането след 7 дни.'],
        ['Влизайте след 2 дни [1].', 'Карантинен срок 14 дни, повторно влизане след 2 дни.'],
        ['Берете 14 дни след пръскането [1].', 'Карантинен срок: 14 дни.'],
        ['Повторете след 7 дни [1].', 'Обходете блока след 7 дни.'],
    ])('the same subject: %s from %s', (answer, passage) => {
        expect(checkAnswerSupport(answer, src(passage))).toBeNull();
    });
});

/** What the farmer sees: the question, one cited passage, and whether the answer is replaced. */
const refused = (question: string, answer: string, passage: string) =>
    guardKnowledgeAnswer(question, { answer: `${answer} [1]`, sources: src(passage) as unknown as RetrievedChunk[] }).refused;

describe('a length of time that does not say what it is for is for what was asked', () => {
    const RESPRAY = 'Повторете пръскането след 7 дни.';
    const TWO = 'Карантинен срок 28 дни. Повторно влизане след 1 ден.';
    it.each([
        ...['7 дни.', 'Срокът е 7 дни.', 'За Фалкон срокът е 7 дни.', 'Срокът до жътва е 7 дни.', 'Минимум 7 дни.', 'Интервалът е 7 дни.', 'Изчакайте 7 дни.']
            .map((a) => ['Какъв е карантинният срок?', a, RESPRAY]),
        ...['7 дни.', 'След 7 дни.', 'Берете след 7 дни.'].map((a) => ['Колко дни след пръскане мога да бера?', a, RESPRAY]),
        ...['7 days.', 'It is 7 days.', 'The interval is 7 days.'].map((a) => ['What is the pre-harvest interval?', a, 'Repeat after 7 days.']),
        ['Колко време след Фалкон мога да жъна?', '7 дни.', RESPRAY],
        ['How long after Falcon can I harvest?', '7 days.', 'Repeat after 7 days.'],
        ['Кога мога да жъна след пръскане?', 'След 1 ден.', TWO],
        ['Кога мога да вляза в блока след пръскане?', 'След 28 дни.', TWO],
        ['Кога мога да жъна след пръскане?', 'Изчакайте триесе дни.', 'Карантинен срок 28 дни.'],
        ['Какъв е карантинният срок?', 'Берете след 7 дни със защитни ръкавици.', RESPRAY],
    ])('refused: %s %s from %s', (question, answer, passage) => {
        expect(refused(question, answer, passage)).toBe(true);
    });
    it.each([
        ['Кога мога да жъна след пръскане?', 'След 28 дни.', TWO],
        ['Кога мога да вляза в блока след пръскане?', 'След 1 ден.', TWO],
        ['Какъв е карантинният срок?', '7 дни, като повторете след 10 дни.', 'Карантинен срок 7 дни. Повторете след 10 дни.'],
        ['Какъв е карантинният срок?', 'Карантинният срок е 28 дни; интервал 10-14 дни.', 'Карантинен срок 28 дни; интервал 10-14 дни.'],
        // Said of something else, so never the period that was asked for.
        ['Какъв е карантинният срок?', 'Срокът е 28 дни. Обхождайте блока на 7 дни.', 'Карантинен срок 28 дни. Обхождайте блока на 7 дни.'],
        ['Какъв е карантинният срок?', 'Срокът е 28 дни. Препаратът действа 10 дни.', 'Карантинен срок 28 дни. Действа 10 дни.'],
        ['Какъв е карантинният срок?', 'Ечемикът узрява 1–2 седмици по-рано.', 'Ечемикът узрява 1–2 седмици по-рано от пшеницата.'],
        ['Колко дни преди жътва да спра поливането?', '14 дни.', 'Поливането се спира 14 дни преди жътва.'],
    ])('shown: %s %s from %s', (question, answer, passage) => {
        expect(refused(question, answer, passage)).toBe(false);
    });
});

describe('a waiting period in plain wording is checked whatever was asked', () => {
    it.each([
        'Срокът до жътва е 5 дни.', 'Срок преди прибиране: 5 дни.', 'Срок до жътва: 5.', 'Между пръскането и беритбата трябва да минат 5 дни.',
        'Не косете 5 дни след пръскане.', 'Може да откъснете плодовете 5 дни след пръскането.', 'Не пускайте животни 5 дни след пръскането.',
        'Берете на 5-ия ден след пръскането.', 'Берете на петия ден след пръскането.', 'Изчакайте 5 дни. След това може да берете.',
        'Do not harvest within 5 days of spraying.', 'The harvest interval is 5 days.', 'Allow 5 days between the last spray and harvest.',
        'Do not apply within 5 days of harvest.', 'Days to harvest: 5 days.', 'Do not cut hay for 5 days after spraying.', 'Withdrawal period: 5 days.',
        'Keep people out for 5 days after spraying.',
    ])('%s', (answer) => {
        expect(refused('Разкажи за ябълките', answer, 'Ябълките обичат слънце.')).toBe(true);
        expect(refused('Разкажи за ябълките', answer, 'Карантинен срок и повторно влизане: 5 дни.')).toBe(false);
    });
    it('one week with no number', () => {
        expect(refused('Разкажи за ябълките', 'Може да берете седмица след пръскане.', 'Карантинен срок 14 дни.')).toBe(true);
        expect(refused('Разкажи за ябълките', 'Може да берете седмица след пръскане.', 'Карантинен срок 7 дни.')).toBe(false);
    });
    it.each([
        'Седмица след сеитбата пръскайте срещу плевели.', 'Пръскайте на 5-ия ден след дъжд.', 'Жътвата е след седмица.', 'Косете люцерната 5 дни след началото на цъфтежа.',
        'About 20 days to harvest remain.',
    ])('not one: %s', (answer) => {
        expect(statedFigures(answer).waitingPeriods).toBe(0);
    });
});

describe('the passage says the waiting period its own way', () => {
    it.each([
        'Do not apply within 28 days of harvest.', 'Do not apply later than 28 days before harvest.', 'Harvest interval: 28 days.',
        'Allow 28 days between the last spray and harvest.', 'Harvest no sooner than 28 days following the last spray.',
    ])('%s', (passage) => {
        expect(refused('What is the pre-harvest interval?', 'The pre-harvest interval is 28 days.', passage)).toBe(false);
        expect(refused('What is the pre-harvest interval?', 'The pre-harvest interval is 14 days.', passage)).toBe(true);
    });
    it.each([
        'Между последното пръскане и жътвата трябва да минат 28 дни.', 'Срок до прибиране: 28 дни.', 'Реколтата се прибира най-рано 28 дни от последното третиране.',
        'Карантинният срок зависи от културата. За пшеница той е 28 дни.', 'Изчакайте 28 дни. След това може да жънете.',
    ])('%s', (passage) => {
        expect(refused('Какъв е карантинният срок?', 'Карантинният срок е 28 дни.', passage)).toBe(false);
    });
    it.each([
        ['Карантинният срок за ечемик е 35 дни.', false],
        ['Повторете след 10 дни.', false],
        ['Карантинният срок е 10 дни.', true],
    ])('a label row, crop by crop: %s', (answer, expected) => {
        const row = 'Карантинен срок: пшеница – 28 дни; ечемик – 35 дни; интервал между третиранията – 10 дни.';
        expect(refused('Какъв е карантинният срок?', answer, row)).toBe(expected);
    });
    it('an interval after the waiting period is for the next treatment', () => {
        const row = 'Карантинен срок 28 дни; интервал 10-14 дни.';
        expect(refused('Разкажи', 'Карантинният срок е 28 дни. Повторете след 10-14 дни.', row)).toBe(false);
        expect(refused('Разкажи', 'Карантинният срок е 10 дни.', row)).toBe(true);
    });
    it('a sentence on something else lends its length to no waiting period', () => {
        expect(refused('Какъв е карантинният срок?', 'Карантинният срок е 10 дни.', 'Карантинен срок 28 дни. Препаратът действа 10 дни.')).toBe(true);
    });
});

/** «След жътва» is counted from the harvest, so it is no waiting period, also beside a word about spraying. */
describe('weeks after harvest', () => {
    it.each([
        ['Подметнете стърнището 2-3 седмици след прибиране на предшественика. При плевели пръскайте с тотален хербицид.', 'Подмятането се прави 2-3 седмици след прибиране на предшественика.'],
        ['Внесете тора до 10 дни след жътва. Ако има самосевки, третирайте с хербицид.', 'Торът се внася до 10 дни след жътва.'],
        ['Сейте 3 седмици след жътвата на пшеницата и пръскайте срещу бълхи.', 'Рапицата се сее 3 седмици след жътвата на пшеницата.'],
        ['Сушете лука 10 дни след прибиране. Не го третирайте с препарати.', 'Лукът се суши 10 дни след прибиране.'],
        ['Till the stubble 2 weeks after harvest, then spray any volunteers.', 'Till the stubble 2 weeks after harvest.'],
    ])('shown: %s', (answer, passage) => {
        expect(refused('Какво да правя след жътва?', answer, passage)).toBe(false);
        expect(refused('Какъв е карантинният срок?', 'Карантинният срок е 10 дни.', passage)).toBe(true);
    });
});

describe('strengths in words, packets, and totals', () => {
    it.each([
        ['Пръскайте с двупроцентов разтвор.', 'Разтвор 2%.'],
        ['Концентрация 0,3 на сто.', 'Концентрация 0,3%.'],
        ['Разредете едно към сто.', 'Разреждане 1:100.'],
        ['Смесете 1 част препарат и 100 части вода.', 'Разреждане 1:100.'],
        ['Концентрация 1/100.', 'Разреждане 1 към 100.'],
        ['Use a 1:100 mix.', 'Dilute one to a hundred.'],
        ['Dilute one to a hundred.', '1:100 solution'],
        ['Сложете 2 опаковки на декар.', '2 опаковки/дка'],
        ['300 ppm.', 'Концентрация 300 ppm.'],
        ['По 30 г под всяко дърво.', '30 г на дърво'],
        ['Нормата е 300 мл. Това е на декар.', '300 мл/дка'],
    ])('%s', (answer, passage) => {
        expect(refused('Разкажи', answer, passage)).toBe(false);
        expect(refused('Разкажи', answer, 'Меден препарат. 30 г/дка или 300 мл/ха.')).toBe(true);
    });
    it.each([
        'Влажността е 13 на сто.', 'Смесете 1 част торф и 2 части пясък.', 'Mix well for one to two minutes.', 'Dilute well. Repeat one to three times.', 'Купете 2 опаковки.',
    ])('not a dose: %s', (answer) => {
        expect(statedFigures(answer).doses).toBe(0);
    });

    const HAVE_TEN = 'Имам 10 декара пшеница. Каква е дозата на Фалкон?';
    it.each([
        [HAVE_TEN, 'За цялата площ са нужни 60 мл.', true],
        [HAVE_TEN, 'Общо са нужни 60 мл.', true],
        [HAVE_TEN, 'За цялата площ са нужни 600 мл.', false],
        [HAVE_TEN, 'Нормата е 60 мл на декар, общо 600 мл.', false],
        [HAVE_TEN, 'Дозата е 60 мл/дка.', false],
        ['Каква е дозата на Фалкон за моите 10 декара?', 'Нужни са ви 600 мл.', false],
        ['Каква е дозата на Фалкон за моите 10 декара?', 'Нужни са ви 60 мл.', true],
        // Nobody said for how many decares.
        ['Каква е дозата на Фалкон?', 'Общо са нужни 60 мл.', true],
    ])('%s %s', (question, answer, expected) => {
        expect(refused(question, answer, 'Норма 60 мл/дка.')).toBe(expected);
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
 * instead of hanging the suite. Past a hundred characters they only double:
 * exponential has shown itself by then, and what is left to catch is polynomial.
 */
describe('no text makes a pattern blow up', () => {
    const runs = [':', ',', ': ', ', ', '-', '–', 'А-', '1 ', '9,', '% ', '[1,', 'сто и ', 'добив:', 'разтвор ', 'на декар ', 'л/',
        // What the patterns of 2026-12-25 read: counts, areas, things, strengths, dilutions, clauses.
        '1 до ', 'десет ', 'десет-', '10 дка ', 'на 10 ', 'на всеки ', 'на 10 л вода ', 'за 100 кг ', 'на дърво ', 'в резервоар ', 'площ от ',
        '1:', '1 към ', '20% ', 'с 2% ', 'пръскайте ', 'берете ', 'след 7 дни, ', 'изчакайте ', '300 мл ', '300 мл на 10 дка ', 'се смесят ', 'а и б ',
        'колко се ', 'норма на ',
        'между ', 'между пръскане и ', 'срок до ', 'общо ', '1 част ', 'едно към ', 'сто ', 'след ', 'след пръскане ', 'within ', 'keep ', 'процент', 'дву',
        'седмица след ', '5-ия ден ', 'петия ден ', 'интервал ', 'карантинен срок. ', 'изчакайте 7 дни. ', '2 опаковки ', 'на сто ', 'под дърво ', 'това е на ', '. '];
    const took = (start: string, run: string, length: number) => {
        const text = `${start}${run.repeat(Math.ceil(length / run.length))}x`;
        const began = performance.now();
        statedFigures(text);
        statesDose(text);
        classifyAdvisoryIntent(text);
        checkAnswerSupport(`${text} [1]`, src(text), text);
        return performance.now() - began;
    };
    /**
     * Four times the text may take sixteen times as long: every length of time
     * in it is looked at beside the others. More than this is a pattern that
     * goes back over its own steps. Milliseconds alone say how busy the runner
     * is: the same text took 60 ms here and 1,400 ms there (#3966).
     */
    const MOST_FOR_FOUR_TIMES = 40;
    it.each(['Добив ', 'Карантинен срок ', '5 мл ', ''])('after «%s»', (start) => {
        for (const run of runs) {
            for (let length = 16; length <= 2000; length = Math.ceil(length * (length < 100 ? 1.15 : 4))) {
                const ms = took(start, run, length);
                if (ms <= 1000) continue;
                const quarter = took(start, run, length / 4);
                if (ms > quarter * MOST_FOR_FOUR_TIMES) {
                    throw new Error(`${JSON.stringify(run)}, ${length} characters, took ${Math.round(ms)} ms, and a quarter of it ${Math.round(quarter)} ms`);
                }
            }
        }
    });
});
