/**
 * The dashboard briefing states no dose (2026-12-24). A farm's own spray
 * article can reach the prompt, the card carries no disclaimer, and one
 * briefing is shown to the whole farm for hours.
 */
const create = jest.fn();
jest.mock('@anthropic-ai/sdk', () => ({
    __esModule: true,
    default: class {
        messages = { create: (...a: unknown[]) => create(...a) };
    },
}));
jest.mock('@/env', () => ({ env: { ANTHROPIC_API_KEY: 'test-key' } }));
jest.mock('@/app-layer/ai/platform-budget', () => ({
    isPlatformAiSpendAllowed: jest.fn(async () => true),
    recordPlatformAiUsage: jest.fn(async () => undefined),
}));

import { generateFieldBriefing, type FieldBriefing } from '@/app-layer/ai/field-briefing';

async function brief(over: Partial<FieldBriefing>, blockName = 'Север', locale = 'bg') {
    create.mockResolvedValue({
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{
            type: 'tool_use',
            name: 'field_briefing',
            input: { headline: 'Огледайте посева', summary: 'Посевът е в добро състояние.', actions: [], ...over },
        }],
    });
    return generateFieldBriefing({
        today: '2026-12-21',
        satelliteAvailable: false,
        fields: [{ name: blockName, crops: ['Wheat'], areaHa: 1, ndvi: null, ndmi: null }],
        season: null,
        openTaskCount: 0,
        recentJournalCount: 0,
        locale,
    });
}
const action = (text: string) => ({ field: null, action: text, priority: 'high' as const });

beforeEach(() => create.mockReset());

it('an action that states a dose or a waiting period is dropped, the others stay', async () => {
    const out = await brief({
        actions: [
            action('Напръскайте блок Север с 1,5 л/дка.'),
            action('Внесете 30 г/м² карбамид на слабите петна.'),
            action('Проверете за ръжда по флаговия лист.'),
            action('Спазвайте карантинен срок 14 дни.'),
        ],
    });
    expect(out?.actions.map((a) => a.action)).toEqual(['Проверете за ръжда по флаговия лист.']);
});

it('a prescribing sentence is cut from the summary', async () => {
    const out = await brief({ summary: 'Времето е сухо. Внесете 20 кг/дка селитра. Почвата е студена.' });
    expect(out?.summary).toBe('Времето е сухо. Почвата е студена.');
});

it.each([
    ['the headline', { headline: 'Пръскайте с 200 мл/дка' }],
    ['the whole summary', { summary: 'Внесете 20 кг/дка селитра.' }],
])('no card at all when the dose is %s', async (_what, over) => {
    expect(await brief(over)).toBeNull();
});

it.each(['Добивът досега е 520 кг/дка.', 'Добивът досега е 520 кг/дка. Посевът е здрав.'])(
    'the yield the farm recorded stays: %s',
    async (summary) => {
        expect((await brief({ summary }))?.summary).toBe(summary);
    },
);
it('and in English', async () => {
    const summary = 'Yield is 520 kg/ha so far.';
    expect((await brief({ summary }, 'North', 'en'))?.summary).toBe(summary);
});

it('a dose for a higher yield is still a dose', async () => {
    expect(await brief({ summary: 'За по-висок добив са нужни 20 кг/дка.' })).toBeNull();
    expect(await brief({ summary: 'При добив от 600 кг/дка внесете 20 кг/дка.' })).toBeNull();
});

it('a block called «Блок 12 Г» is a name, not twelve grams', async () => {
    const out = await brief({ summary: 'Блок 12 Г е сух.', actions: [action('Огледайте Блок 12 Г.')] }, 'Блок 12 Г');
    expect(out?.summary).toBe('Блок 12 Г е сух.');
    expect(out?.actions).toHaveLength(1);
    // And the name hides no dose beside it.
    expect(await brief({ summary: 'Внесете 12 Г/дка на Блок 12 Г.' }, 'Блок 12 Г')).toBeNull();
});
