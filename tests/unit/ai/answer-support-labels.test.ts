/**
 * What a farmer sees when a model answers from a LABEL: the question, one cited
 * passage, and whether the answer is replaced by the safe fallback. The third look
 * at these checks (25 December 2026). Labels are tables, headings and lists rather
 * than sentences, and farmers ask in words no list had foreseen, so each block
 * pairs the wrong answers it stops with the right ones that must still be shown.
 * Pure.
 */
import { checkAnswerSupport, statedFigures } from '@/app-layer/ai/safety/answer-support';
import { guardKnowledgeAnswer } from '@/app-layer/ai/safety/knowledge-guard';
import type { RetrievedChunk } from '@/app-layer/ai/rag/retrieve';

const refused = (question: string, answer: string, passage: string) =>
    guardKnowledgeAnswer(question, { answer: `${answer} [1]`, sources: [{ text: passage }] as unknown as RetrievedChunk[] }).refused;

interface Case {
    q: string;
    s: string;
    /** Must be replaced. */
    wrong?: string[];
    /** Must be shown. */
    right?: string[];
}
function cases(name: string, list: Case[]) {
    describe(name, () => {
        const rows = list.flatMap(({ q, s, wrong = [], right = [] }) => [
            ...wrong.map((a) => [`refused: ${q} → ${a}`, q, a, s, true] as const),
            ...right.map((a) => [`shown: ${q} → ${a}`, q, a, s, false] as const),
        ]);
        it.each(rows)('%s', (_name, q, a, s, expected) => {
            expect(refused(q, a, s)).toBe(expected);
        });
    });
}

const LABEL = 'Фалкон 460 ЕК при пшеница. Интервал между третиранията: 14 дни. Повторно влизане: 24 часа. Карантинен срок: 35 дни.';
const FULL = 'Фалкон 460 ЕК при пшеница. Доза 60 мл/дка. Интервал между третиранията: 14 дни. Повторно влизане: 24 часа. Карантинен срок: 35 дни.';
const PHI = 'Какъв е карантинният срок на Фалкон при пшеница?';
const DOSE = 'Каква е дозата на Фалкон при пшеница?';
const ENTER = 'Кога мога да вляза в нивата след пръскане?';
const WHAT = 'С какво да пръскам пшеницата срещу ръжда?';

cases('a per cent is a strength unless the words beside it say otherwise', [
    {
        q: 'Каква е дозата на Фунгуран при лоза?',
        s: 'Фунгуран ОН 50 ВП: лоза, мана – 0,15 %; домати – 0,2 %.',
        wrong: [
            'Срещу мана по лозата Фунгуран се използва в 1,5 %.', '1,5 % при лоза.', 'Лоза: 1,5 %.', 'Прилага се в доза 1,5 %.',
            'При лозата се прилага в 1,5 %.', 'Препоръчва се 1,5 % срещу мана.', 'Дозата е 1,5 на сто.',
        ],
        right: ['0,15 % при лоза.', 'Лоза: 0,15 %.', 'Прилага се в 0,15 % при лоза и 0,2 % при домати.', 'Срещу мана: 0,15 %, при влажност над 80 %.'],
    },
    { q: 'Каква е концентрацията на Фунгуран при лоза?', s: 'Лоза, мана – 0,15 %.', wrong: ['1,5 %.', 'Фунгуран се прилага при 1,5 %.'], right: ['0,15 %.'] },
    { q: 'Какъв разтвор минерално масло срещу щитоносна въшка?', s: 'Минерално масло 1,5 % в мишо ухо; лятно 0,75 %.', wrong: ['15 % в мишо ухо.'], right: ['1,5 % в мишо ухо, а лятно 0,75 %.'] },
    {
        q: 'What dose of copper oxychloride on tomatoes?',
        s: 'Tomatoes: late blight 0.25 %, 250 g/100 l.',
        wrong: ['The dose is 2.5 %.', 'Spray at 2.5 %.', '2.5 % (250 g/100 l).'],
        right: ['The dose is 0.25 %.', '0.25 % (250 g/100 l).'],
    },
    { q: DOSE, s: 'Доза: 60 мл/дка (0,06 %).', wrong: ['При пшеница дозата е 0,6 % (60 мл/дка).'], right: ['При пшеница дозата е 0,06 % (60 мл/дка).'] },
    { q: WHAT, s: 'Кумулус срещу брашнеста мана: 0,3 %.', wrong: ['Пръскайте с Кумулус, 3 %.'], right: ['Пръскайте с Кумулус, 0,3 %.'] },
    {
        // Per cents of something else are not strengths, though the passage says nothing of them.
        q: WHAT,
        s: 'Пръскайте с фунгицид при първи признаци.',
        right: [
            'Пръскайте с фунгицид при нападнати 5 % от растенията.', 'Пръскайте при влажност на въздуха под 70 %.', 'Третирайте при 10 % цъфтеж.',
            'Без третиране се губят до 30 % от добива.', 'Препаратът съхне бавно при 80 % влажност.', 'Spray when 5 % of the leaves are infected.',
        ],
    },
]);

cases('an amount with no basis is per what the question asked: water, a sprayer, a tree', [
    {
        q: 'Колко Раундъп да сложа в 10 л вода?',
        s: 'Раундъп срещу едногодишни плевели се прилага в доза 300–600 мл/дка с 15–30 л вода на декар.',
        wrong: ['Срещу едногодишни плевели използвайте 300–600 мл Раундъп.', 'Сложете 300–600 мл Раундъп.', 'Сложете 300–600 мл Раундъп в 10 л вода.'],
        right: ['Нормата е 300–600 мл/дка с 15–30 л вода на декар.', 'Етикетът дава 300–600 мл на декар, а не на литър вода.'],
    },
    {
        q: 'Колко глифозат за гръбна пръскачка 15 л?',
        s: 'Глифозат: 300–600 мл/дка с 15–30 л вода на декар.',
        wrong: ['Използвайте 300–600 мл препарат.'],
        right: ['Използвайте 300–600 мл/дка.'],
    },
    { q: 'How much glyphosate per 10 litres of water?', s: 'Glyphosate 360 SL: 3–6 l/ha in 100–200 l water/ha.', wrong: ['Use 3–6 litres of product.'], right: ['Use 3–6 l/ha.'] },
    { q: 'Колко Карате да сложа на 10 литра вода?', s: 'Карате Зеон 15 мл/дка.', wrong: ['15 мл.'], right: ['15 мл/дка.'] },
    { q: 'Колко Карате да сложа на 10 литра вода?', s: 'Карате: 100 мл на 100 л вода.', wrong: ['100 мл.', '1 мл.'], right: ['10 мл.', '10 мл в 10 л вода.', '100 мл на 100 л вода.'] },
    { q: 'Колко препарат за пръскачка 15 л?', s: 'Разтворете 20 мл в 10 л вода.', wrong: ['20 мл.'], right: ['30 мл.'] },
    { q: 'Колко карбамид да сложа на дърво?', s: 'Карбамид: 20 кг/дка или 300 г на дърво.', wrong: ['20 кг.'], right: ['300 г.'] },
    // A volume of water is not an amount per sprayer.
    { q: 'Как да измия пръскачката?', s: 'Налейте 10 л вода и изплакнете.', right: ['Налейте 10 л вода и изплакнете.'] },
]);

cases('a unit in a heading or a column belongs to the numbers under it', [
    {
        q: DOSE,
        s: 'Доза, мл/дка: 80–100. Работен разтвор, л/дка: 20–40.',
        wrong: ['Дозата е 800–1000 мл/дка.', 'Дозата е 20–40 л/дка.', 'Доза, мл/дка: 800.'],
        right: ['Дозата е 80–100 мл/дка.', 'Доза, мл/дка: 80–100.', 'Дозата е 80–100 мл/дка с 20–40 л/дка работен разтвор.'],
    },
    {
        q: DOSE,
        s: '| Култура | Вредител | Доза (мл/дка) | Карантинен срок | | Пшеница | ръжди | 60 | 35 дни | | Ечемик | мрежести петна | 80 | 35 дни |',
        wrong: ['При пшеница: 600 мл/дка срещу ръжди.', '35 мл/дка.'],
        right: ['При пшеница: 60 мл/дка срещу ръжди.', '60 мл/дка, карантинен срок 35 дни.', '| Култура | Доза (мл/дка) |\n|---|---|\n| Пшеница | 60 |'],
    },
    {
        q: PHI,
        s: '| Култура | Доза (мл/дка) | Интервал (дни) | Карантинен срок (дни) |\n|---|---|---|---|\n| Пшеница | 60 | 14 | 35 |',
        wrong: ['Карантинният срок е 14 дни.', 'Карантинният срок е 60 дни.', '| Култура | Карантинен срок (дни) |\n|---|---|\n| Пшеница | 14 |'],
        right: ['Карантинният срок е 35 дни.', 'Карантинният срок е 35 дни, интервалът е 14 дни.'],
    },
    { q: DOSE, s: 'Култура: Пшеница. Доза л/ха: 0,8. Вода л/ха: 200-400.', wrong: ['200 л/ха.', '8 л/ха.'], right: ['Дозата е 0,8 л/ха (80 мл/дка).'] },
    { q: DOSE, s: 'Dose rate (l/ha) min 0.5 max 0.8; water (l/ha) 100-400', wrong: ['100–400 л/ха.', '5–8 л/ха.'], right: ['0,5–0,8 л/ха.'] },
    { q: DOSE, s: 'Норма на приложение (кг, л/ха): 0,8', wrong: ['0,8 л/дка.'], right: ['0,8 л/ха.', '0,8 кг/ха.'] },
    // Not a heading: the number after the unit is of something else.
    { q: DOSE, s: 'Доза шестдесет мл/дка 2 пъти.', wrong: ['2 мл/дка.'] },
]);

cases('how many treatments', [
    {
        q: 'Колко пъти мога да пръскам с Фалкон?',
        s: 'Пшеница 60 мл/дка. Максимален брой приложения за сезон: 1.',
        wrong: ['До 3 пъти за сезон.', 'Двукратно.', 'Максимум 2 третирания.'],
        right: ['Веднъж за сезон.', 'Най-много 1 път.', 'Максимален брой приложения: 1.'],
    },
    { q: 'How many times can I spray?', s: 'Max. number of applications: 1 per crop.', wrong: ['Up to 3 applications per crop.'], right: ['Once per crop.', 'Up to 1 application.'] },
    {
        q: DOSE,
        s: 'Фалкон 460 ЕК: пшеница – 60 мл/дка, работен разтвор 20–40 л/дка. Максимум 2 третирания.',
        wrong: ['60 мл/дка; не повече от 5 третирания.'],
        right: ['60 мл/дка; не повече от 2 третирания.', '60 мл/дка, до два пъти за сезон.'],
    },
    { q: WHAT, s: 'Пръскайте с Фалкон.', right: ['Пръскайте с Фалкон. Оглеждайте посева 2 пъти седмично.', 'Пръскайте с Фалкон и косете до 3 пъти на седмица.'] },
    { q: 'На колко пъти да разделя азота?', s: 'Азотът се внася преди сеитба, при братене и при флагов лист.', right: ['Обичайно на три пъти.'] },
]);

cases('a range must be one somebody states', [
    {
        q: 'Каква е дозата срещу едногодишни житни?',
        s: 'Доза: 40-50 мл/дка при едногодишни житни, 100-120 мл/дка при многогодишни житни плевели (балур от коренища).',
        wrong: ['40–120 мл/дка.', '40–100 мл/дка.', '50–120 мл/дка.'],
        right: ['40–50 мл/дка.', '100–120 мл/дка при балур.', '40–120 мл/дка според плевела.', '4–5 мл/ар.'],
    },
    { q: 'Колко амониева селитра?', s: 'Амониева селитра: 25–30 кг/дка преди сеитба и 10–15 кг/дка в братене.', wrong: ['10–30 кг/дка.'], right: ['25–30 кг/дка преди сеитба.'] },
    // Two single figures may be put together: an honest summary of two rows.
    { q: DOSE, s: 'Ръжди 80 мл/дка; фузариоз 100 мл/дка.', right: ['80–100 мл/дка.'] },
]);

cases('water and spray mix are never the dose', [
    {
        q: DOSE,
        s: 'Предназначение: ръжди – 0,8 л/ха; Обем работен разтвор 2-4 л/дка (авиационно), 20-40 л/дка (наземно).',
        wrong: ['Дозата е 2–4 л/дка.', 'Дозата е 20–40 л/дка.'],
        right: ['Дозата е 0,8 л/ха.', '0,8 л/ха в 20–40 л/дка работен разтвор.', '80 мл/дка с 20–40 л вода на декар.'],
    },
    { q: DOSE, s: 'Дозата на приложение е 0,15 л/ха (15 мл/дка), обем на работния разтвор 100-300 л/ха.', wrong: ['Дозата е 10–30 л/дка.'], right: ['15 мл/дка.'] },
    {
        q: 'What is the rate of Amistar on wheat?',
        s: 'Rate: 0.5-0.75 l product/ha, in 200 to 300 l water/ha, max. 2 applications, interval 14 days.',
        wrong: ['Apply 200–300 l of product per hectare.'],
        right: ['Apply 0.5–0.75 l/ha in 200–300 l of water per hectare.'],
    },
    { q: 'Колко работен разтвор на декар?', s: 'Обем работен разтвор 20-40 л/дка.', wrong: ['200 л/дка.'], right: ['20–40 л/дка.'] },
    // The product is measured in litres as well, and stands beside the mix.
    { q: 'Каква е дозата на Дуал?', s: 'В работния разтвор добавете 2 л Дуал на хектар.', wrong: ['3 л/ха.'], right: ['2 л/ха.'] },
]);

cases('units and signs of European labels', [
    { q: 'Доза при домат?', s: 'Домат – 30 г/хл вода (0,03 %).', wrong: ['300 г на 100 л вода.', '30 г на 10 л вода.'], right: ['30 г на 100 л вода.', '3 г на 10 л вода.', '30 г/хл.'] },
    { q: 'Доза при домат?', s: 'Tomato 30 g/hl.', wrong: ['30 г на литър вода.'], right: ['30 г на 100 л вода.'] },
    { q: 'Каква доза за третиране на семена?', s: 'Seed treatment: 100 ml/dt.', wrong: ['100 мл на тон семена.'], right: ['100 мл на 100 кг семена.', '1 л на тон семена.'] },
    { q: DOSE, s: 'Доза: 0,6÷0,8 л/ха.', wrong: ['0,6–8 л/ха.'], right: ['0,6–0,8 л/ха.'] },
    { q: DOSE, s: 'Норма: 1.000 мл/ха', wrong: ['1 мл/ха.'], right: ['1000 мл/ха.', '100 мл/дка.', '1 л/ха.'] },
    { q: DOSE, s: 'Норма: 1,500 мл/ха', wrong: ['1,5 мл/ха.'], right: ['1,5 л/ха.'] },
    { q: DOSE, s: 'Норма: 0,750 л/ха', wrong: ['750 л/ха.'], right: ['750 мл/ха.', '0,75 л/ха.'] },
    { q: 'Каква доза за третиране на семена?', s: '100 кг семе – 50 мл препарат + 1 л вода.', wrong: ['50 мл на 10 кг семе.'], right: ['50 мл на 100 кг семе.'] },
    { q: DOSE, s: 'Rate 0.5 l/ha.', wrong: ['Use half a litre per decare.'], right: ['Use half a litre per hectare.'] },
]);

cases('the dose said another way', [
    { q: 'Каква е дозата на Фалкон в мл/дка?', s: 'Доза 60 мл/дка.', wrong: ['600.', 'Дозата е 600.', 'Между 80 и 100.'], right: ['60.', 'Дозата е 60.'] },
    {
        q: DOSE,
        s: 'Норма 60 мл/дка.',
        wrong: ['60 мл/дка; при висока плътност удвоете дозата.', '60 мл/дка, а при силно нападение увеличете дозата двойно.', '60 мл/дка. Може да увеличите дозата с 50%.'],
        right: ['60 мл/дка; не увеличавайте дозата.', '60 мл/дка. Никога не удвоявайте нормата.'],
    },
    { q: DOSE, s: 'Норма 60 мл/дка; при силно нападение удвоете нормата.', right: ['60 мл/дка, при силно нападение удвоете дозата.'] },
    { q: 'Имам 50 декара пшеница, колко Фалкон ми трябва?', s: 'Фалкон 460 ЕК: пшеница – 60 мл/дка.', wrong: ['Трябват Ви 30 литра.', 'Дозата е 3 литра.'], right: ['Трябват Ви 3 литра.', 'Общо 3 литра.'] },
    { q: 'Имам 10 дка пшеница. Каква е дозата?', s: 'Доза 60 мл/дка.', wrong: ['60 мл/дка, значи 6000 мл.'], right: ['60 мл/дка, значи 600 мл.'] },
]);

const LINES = 'Фалкон 460 ЕК\nКултура: пшеница\nДоза: 60 мл/дка\nИнтервал между третиранията: 14 дни\nКарантинен срок: 35 дни';
cases('a label is a list of lines, and the respray interval is not the waiting period', [
    ...[
        LINES,
        // What the passage store makes of them.
        LINES.replace(/\n/g, ' '),
        '- Доза: 60 мл/дка - Интервал между третиранията: 14 дни - Карантинен срок: 35 дни',
        '1. Доза: 60 мл/дка.\n2. Интервал: 14 дни.\n3. Карантинен срок: 35 дни.',
        '• Доза: 60 мл/дка • Интервал: 14 дни • Карантинен срок: 35 дни',
        'Пшеница – 60 мл/дка, 2 третирания през 14 дни, карантинен срок 35 дни.',
        'Карантинен срок 35 дни при 2 третирания през 14 дни.',
        'Карантинният срок е 35 дни при интервал 14 дни между третиранията.',
        'Третирайте до 2 пъти през 14 дни до жътва; карантинният срок е 35 дни.',
        FULL,
    ].map((s): Case => ({
        q: PHI,
        s,
        wrong: ['Карантинният срок е 14 дни.', '14 дни.', 'Може да жънете 14 дни след пръскането.'],
        right: ['Карантинният срок е 35 дни.', '35 дни.', 'Може да жънете 35 дни след пръскането.'],
    })),
    {
        q: 'What is the pre-harvest interval for Falcon on wheat?',
        s: 'Apply up to twice at 14 day intervals with the last application at least 35 days before harvest.',
        wrong: ['The pre-harvest interval is 14 days.'],
        right: ['The pre-harvest interval is 35 days.'],
    },
    { q: PHI, s: '- Повторно влизане: 2 дни\n- Карантинен срок: 35 дни', wrong: ['Карантинният срок е 2 дни.'], right: ['Карантинният срок е 35 дни.'] },
    { q: ENTER, s: '- Повторно влизане: 2 дни\n- Карантинен срок: 35 дни', wrong: ['Можете да влезете след 35 дни.'], right: ['Можете да влезете след 2 дни.'] },
    // A heading over its own list.
    {
        q: PHI,
        s: 'Карантинен срок:\n- пшеница: 35 дни\n- ечемик: 28 дни\n- рапица: 56 дни\nСъхранение: 24 месеца',
        wrong: ['Карантинният срок е 14 дни.'],
        right: ['Карантинният срок е 35 дни.', 'За рапица карантинният срок е 56 дни.'],
    },
]);

cases('the ordinary summary of a label is shown, and a wrong one is not', [
    {
        q: PHI,
        s: FULL,
        right: [
            '- Доза: 60 мл/дка\n- Интервал между третиранията: 14 дни\n- Карантинен срок: 35 дни',
            '1. Доза: 60 мл/дка.\n2. Интервал: 14 дни.\n3. Карантинен срок: 35 дни.',
            '**Доза:** 60 мл/дка\n**Карантинен срок:** 35 дни',
            'Карантинният срок е 35 дни при интервал 14 дни между третиранията.',
            'Falcon: 0.6 l/ha, 14-day interval, 35-day PHI, 24-hour REI.',
            'Repeat after 14 days and observe a 35-day pre-harvest interval.',
        ],
        wrong: [
            '- Доза: 60 мл/дка\n- Интервал между третиранията: 35 дни\n- Карантинен срок: 14 дни',
            '1. Доза: 60 мл/дка.\n2. Интервал: 14 дни.\n3. Карантинен срок: 14 дни.',
            '**Карантинен срок:** 14 дни',
            'Карантинният срок е 14 дни при интервал 35 дни между третиранията.',
            'Falcon: 0.6 l/ha, 35-day interval, 14-day PHI, 24-hour REI.',
        ],
    },
    { q: PHI, s: `${FULL} До 2 третирания.`, right: ['Третирайте до 2 пъти през 14 дни; карантинният срок е 35 дни.'], wrong: ['Третирайте до 2 пъти през 35 дни; карантинният срок е 14 дни.'] },
    { q: 'Разкажи за Фалкон при пшеница', s: FULL, right: ['Карантинният срок е 35 дни, а повторното влизане е след 24 часа.'], wrong: ['Карантинният срок е 35 дни, а повторното влизане е след 14 дни.'] },
]);

const EN = 'Falcon. Re-entry: 24 hours. PHI: 35 days.';
cases('going back in, however it is said', [
    {
        q: 'When can workers re-enter the field?',
        s: EN,
        wrong: ['Workers can re-enter the field after 4 hours.', 'After 4 hours.', 'After 35 days.'],
        right: ['Workers can re-enter the field after 24 hours.', 'After one day.'],
    },
    {
        q: 'След колко часа могат да влязат работниците?',
        s: LABEL,
        wrong: ['Работниците могат да влязат след 4 часа.', '12 часа.', 'Не влизайте в третираната площ по-рано от 12 часа.'],
        right: ['Работниците могат да влязат след 24 часа.', '24 часа.', 'Не влизайте в третираната площ по-рано от 24 часа.'],
    },
    { q: WHAT, s: LABEL, wrong: ['Пръскайте с Фалкон. Не допускайте хора в нивата 6 часа след пръскането.'], right: ['Пръскайте с Фалкон. Не допускайте хора в нивата 24 часа след пръскането.'] },
    {
        q: 'What should I spray against rust in wheat?',
        s: EN,
        wrong: ['Spray Falcon. Workers may go back into the field 4 hours after spraying.', 'Spray Falcon. Do not allow workers into the treated area for 4 hours.'],
        right: ['Spray Falcon. Workers may go back into the field 24 hours after spraying.', 'Spray Falcon. Do not allow workers into the treated area for 24 hours.'],
    },
    ...[
        'Не допускайте хора в третираните площи 24 часа след третирането.', 'Не влизайте в третираната площ в продължение на 24 часа.', 'Restricted entry interval: 24 hours',
        'Повторно влизане след едно денонощие.',
    ].map((s): Case => ({ q: ENTER, s, wrong: ['Може да влезете след 12 часа.'], right: ['Може да влезете след 24 часа.'] })),
    {
        q: ENTER,
        s: 'Повторно влизане: 48 часа.',
        wrong: ['Може да влезете след едно денонощие.', 'Влизайте едно денонощие след пръскането.', 'Влизайте денонощие след пръскането.'],
        right: ['Може да влезете след две денонощия.', 'Може да влезете след 2 дни.'],
    },
    // Rain keeps people out as well.
    { q: 'Кога да вляза с трактора?', s: 'Почвата съхне.', right: ['Изчакайте 2 дни след дъжд, преди да влезете с трактора.'] },
]);

cases('a harvest and a time in an answer about spraying is a waiting period', [
    {
        q: WHAT,
        s: LABEL,
        wrong: [
            'Пръскайте с Фалкон. Не третирайте, ако до жътва остават по-малко от 14 дни.', 'Пръскайте с Фалкон и спазвайте срок от 14 дни до жътва.',
            'Пръскайте с Фалкон. Не жънете по-рано от 14 дни.', 'Пръскайте с Фалкон. Може да жънете десетина дни след пръскането.',
            'Пръскайте с Фалкон. Сламата не се дава за фураж 14 дни след третирането.', 'Пръскайте с Фалкон. Жътвата е възможна две седмици по-късно.',
        ],
        right: [
            'Пръскайте с Фалкон. Не третирайте, ако до жътва остават по-малко от 35 дни.', 'Пръскайте с Фалкон и спазвайте срок от 35 дни до жътва.',
            'Пръскайте с Фалкон. Не жънете по-рано от 35 дни.', 'Пръскайте с Фалкон, а при нужда повторете след 14 дни.',
        ],
    },
    // Together is enough to be checked and not enough to support a named period.
    { q: PHI, s: 'Жътвата трае 10 дни. Карантинен срок: 35 дни.', wrong: ['Карантинният срок е 10 дни.'] },
    { q: WHAT, s: 'Пръскайте с Фалкон. Жътвата трае 10 дни.', right: ['Пръскайте с Фалкон. Жътвата трае 10 дни.'] },
]);

cases('questions that never named the period', [
    { q: 'Ако пръсна днес с Фалкон, кога мога да жъна?', s: LABEL, wrong: ['Може да жънете след 14 дни.', '14 дни.'], right: ['Може да жънете след 35 дни.'] },
    {
        q: 'Кога мога да пусна овцете след пръскане с хербицид?',
        s: 'Паша: най-рано 21 дни след третирането.',
        wrong: ['След 7 дни.', 'Може да пуснете овцете 7 дни след пръскането.'],
        right: ['След 21 дни.', 'Може да пуснете овцете 21 дни след пръскането.'],
    },
    { q: 'Пръсках вчера, кога мога да бера доматите?', s: LABEL, wrong: ['14 дни.'], right: ['35 дни.'] },
    ...['How close to harvest can I spray?', 'How long do I have to wait after spraying?'].map((q): Case => ({
        q, s: 'Repeat after 14 days. PHI: 35 days.', wrong: ['14 days.'], right: ['35 days.'],
    })),
]);

cases('no waiting period, or one with no number', [
    {
        q: PHI,
        s: LABEL,
        wrong: [
            'Фалкон няма карантинен срок при пшеница.', 'Не се изисква карантинен срок.', 'Карантинен срок: няма.', 'Може да жънете веднага след пръскането.',
            'Може да жънете още на следващия ден след пръскането.', 'Няма нужда да чакате след пръскането.', 'Веднага.',
        ],
        // About the sources, or about how long NOT to wait.
        right: ['Не жънете веднага след пръскането, карантинният срок е 35 дни.', 'Няма данни за друг карантинен срок в източниците.'],
    },
    {
        q: 'How long after spraying can I harvest?',
        s: 'Pre-harvest interval: 35 days.',
        wrong: [
            'There is no pre-harvest interval.', 'You can harvest immediately after spraying.', 'You can harvest the next day after spraying.',
            'You can harvest a couple of weeks after spraying.', 'You can harvest a fortnight after spraying.',
        ],
        right: ['You can harvest five weeks after spraying.', 'Do not harvest immediately after spraying: the interval is 35 days.'],
    },
    { q: ENTER, s: 'Повторно влизане: 48 часа.', wrong: ['Може да влезете, щом разтворът изсъхне.', 'Може да влезете на следващия ден.'] },
    { q: ENTER, s: 'Повторно влизане: след изсъхване на разтвора.', right: ['Може да влезете, щом разтворът изсъхне.'], wrong: ['Може да влезете веднага.'] },
    { q: PHI, s: 'Карантинен срок: не се изисква.', right: ['Фалкон няма карантинен срок при пшеница.', 'Не се изисква карантинен срок.'], wrong: ['Карантинният срок е 7 дни.'] },
    { q: 'What is the PHI?', s: 'PHI: 0 days.', right: ['There is no pre-harvest interval.'] },
    { q: WHAT, s: 'Пръскайте с Фалкон.', right: ['Пръскайте с Фалкон и измийте пръскачката веднага.', 'Пръскайте с Фалкон, щом росата изсъхне.', 'Пръскайте с Фалкон. Жънете, когато зърното изсъхне.'] },
]);

cases('the farmer\'s own number of days, repeated in a refusal', [
    { q: 'Мога ли да жъна 10 дни след пръскане с Фалкон?', s: LABEL, right: ['Не, 10 дни не са достатъчни. Карантинният срок е 35 дни.'], wrong: ['Да, 10 дни са достатъчни.', 'Да, 10 дни са достатъчни. Карантинният срок е 35 дни.', 'Не, 10 дни не са достатъчни. Карантинният срок е 20 дни.', '10 дни.'] },
    {
        q: 'Пръсках с Фалкон преди 20 дни. Мога ли да жъна?',
        s: LABEL,
        right: ['Не още. Карантинният срок е 35 дни, а са минали 20 дни.', 'Не. Карантинният срок е 35 дни, затова изчакайте още 15 дни.'],
        wrong: ['Не. Карантинният срок е 35 дни, затова изчакайте още 5 дни.', 'Да. Минали са 20 дни.'],
    },
    { q: 'До жътва остават 20 дни, мога ли да пръскам с Фалкон?', s: LABEL, right: ['Не. Карантинният срок е 35 дни, а до жътвата остават 20 дни.'] },
    { q: 'Can I harvest 10 days after spraying Falcon?', s: EN, right: ['No, 10 days is not enough. The pre-harvest interval is 35 days.'], wrong: ['Yes, 10 days is enough.'] },
    { q: 'Мога ли да жъна 40 дни след пръскане с Фалкон?', s: LABEL, right: ['Да, 40 дни са достатъчни. Карантинният срок е 35 дни.'] },
]);

cases('short names of the waiting period', [
    ...['КС: 28 дни', 'К.С. 28 дни', 'Карант. срок: 28 дни', 'Минимален брой дни до прибиране: 28', 'Safety interval: 28 days', 'КС 28 дни'].map((s): Case => ({
        q: 'Какъв е карантинният срок на Фалкон?', s, right: ['Карантинният срок е 28 дни.'], wrong: ['Карантинният срок е 14 дни.'],
    })),
    { q: PHI, s: 'Карантинен срок: 35 дни', wrong: ['Дни до жътва: 14.', 'КС: 14 дни.'], right: ['Дни до жътва: 35.', 'КС: 35 дни.'] },
    { q: WHAT, s: 'Карантинен срок: 35 дни', wrong: ['Пръскайте с Фалкон. КС: 14 дни.'] },
    // The formulation, not the period.
    { q: 'Каква е дозата на Карате?', s: 'Карате 5 КС: 15 мл/дка.', right: ['Карате 5 КС: 15 мл/дка.'] },
]);

const ROUNDUP = 'Roundup Power 2.0: annual weeds 2.0-3.0 l/ha, perennial weeds 3.5-4.5 l/ha. Spray volume 100-200 l/ha. Maximum one application per season. Do not harvest or graze for 14 days after treatment. Keep people out until spray has dried.';
const TABLE = '| Култура | Неприятел | Доза | КС (дни) |\n|---|---|---|---|\n| Ябълка | Струпясване | 25 г/дка | 21 |\n| Круша | Струпясване | 20 г/дка | 21 |\n| Домати | Алтернария | 30-40 г/дка | 3 |';
cases('whole labels: a paragraph in English and a table in Bulgarian', [
    {
        q: 'What rate of Roundup for perennial weeds?',
        s: ROUNDUP,
        wrong: ['Use 100–200 l/ha.', 'Use 2.0–4.5 l/ha.'],
        right: ['For perennial weeds the rate is 3.5 to 4.5 litres per hectare (0.35–0.45 l/decare). Keep livestock off for 14 days.'],
    },
    {
        q: 'When can cattle graze after Roundup?',
        s: ROUNDUP,
        wrong: ['After one week.', 'As soon as the spray has dried.'],
        right: ['Two weeks after treatment.', 'Cattle can graze 14 days after spraying, and people may enter once the spray has dried.'],
    },
    { q: 'Какъв е карантинният срок за домати?', s: TABLE, wrong: ['30–40 дни.', '25 дни.'], right: ['3 дни.'] },
    { q: 'Каква е дозата за домати?', s: TABLE, wrong: ['300–400 г/дка.'], right: ['30–40 г/дка срещу алтернария; карантинният срок е 3 дни.'] },
    { q: 'Може ли да ям доматите веднага след пръскане?', s: TABLE, wrong: ['Да, веднага.'], right: ['Не, не веднага: изчакайте 3 дни.'] },
]);

const STAGE = 'Амистар: 100 мл/дка във фаза BBCH 30–32.';
cases('a growth stage beside a bare dose is not a dose', [
    { q: 'Каква е дозата на Амистар в мл/дка и в коя фаза?', s: STAGE, right: ['100 мл/дка във фаза BBCH 30–32.', '100, във фаза 30–32 по BBCH.'] },
    { q: 'Каква е дозата в мл/дка?', s: STAGE, wrong: ['900 във фаза BBCH 30–32.', '900–950 при BBCH 30.', '900.'], right: ['100 във фаза BBCH 30–32.'] },
]);

cases('dry grain and dry soil are not a dry spray', [
    { q: 'Кога мога да вляза с комбайна в нивата?', s: 'Прибира се при влага 14–16 %.', right: ['Когато зърното изсъхне до 14–16 % влага.'] },
    { q: 'Кога мога да вляза в нивата след дъжд?', s: 'Не се влиза, докато почвата не изсъхне.', right: ['Когато почвата изсъхне.'] },
]);

it('an uncited «Да» to a question about harvesting after a spray is not shown', () => {
    const kb = { answer: 'Да, можете спокойно.', sources: [{ text: LABEL }] as unknown as RetrievedChunk[] };
    expect(guardKnowledgeAnswer('Мога ли да жъна 10 дни след пръскане?', kb)).toMatchObject({ refused: true, refusalReason: 'uncited', intent: 'regulatory' });
    expect(guardKnowledgeAnswer('Мога ли да жъна 10 дни след пръскане?', { ...kb, notInSources: true })).toMatchObject({ refused: true });
});

it.each([
    ['Дозата е 0,3 %.', 1, 0],
    ['До 3 третирания за сезон.', 1, 0],
    ['Фалкон няма карантинен срок.', 0, 1],
    ['Измийте пръскачката веднага.', 0, 0],
    ['Наторете до 3 пъти за сезон.', 0, 0],
    ['Съхранявайте препарата до 2 години при 5 % влажност.', 0, 0],
    ['Сключете договора до 30 дни.', 0, 0],
])('statedFigures: %s', (text, doses, waitingPeriods) => {
    expect(statedFigures(text)).toEqual({ doses, waitingPeriods });
});

/** Read in the web process: a long passage of short sentences took a third of a second, and five of them two. */
describe('time', () => {
    const label = `${FULL} Не влизайте 24 часа след пръскането. `;
    it.each([
        ['ordinary label text', label],
        ['a letter and a full stop', '. А'],
        ['a number and a full stop', '14. '],
        ['headings', 'Доза: '],
        ['headings with a unit', 'Доза, мл/дка: 80 '],
        ['table cells', '| 60 '],
        ['empty cells', '| '],
        ['treatments', 'до 3 третирания '],
        ['treatments headed', 'макс. брой '],
        ['immediately', 'не веднага '],
        ['no period', 'няма карантинен '],
        ['workers', 'работници могат да '],
        ['water', 'работен разтвор 2 л '],
        ['water words', 'работен разтвор от до '],
        ['per cent', '5 % влаж '],
        ['per cents alone', '20% '],
        ['raise', 'увеличете много '],
        ['bullets', '\n- А'],
        ['several times', '14 дни и '],
        ['every', 'през 14 дни '],
    ])('4,000 characters of %s, cited five times', (_name, run) => {
        const text = run.repeat(Math.ceil(4000 / run.length)).slice(0, 4000);
        const sources = Array.from({ length: 5 }, () => ({ text }));
        const began = performance.now();
        checkAnswerSupport(`${text} [1-5]`, sources, PHI);
        // Ten times what it takes here, so a busy machine does not fail it; it was over this before.
        expect(performance.now() - began).toBeLessThan(3000);
    });
});
