/**
 * A block or crop name is the farmer's own spelling. Repeating it back must not
 * cost the farm its whole briefing.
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

import { generateFieldBriefing } from '@/app-layer/ai/field-briefing';

const input = (name: string) => ({
    today: '2026-12-21',
    satelliteAvailable: false,
    fields: [{ name, crops: ['Пшеница'], areaHa: 1, ndvi: null, ndmi: null }],
    season: null,
    openTaskCount: 0,
    recentJournalCount: 0,
    locale: 'bg',
});
const answers = (field: string, action: string) =>
    create.mockResolvedValue({
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [
            {
                type: 'tool_use',
                name: 'field_briefing',
                input: {
                    headline: 'Огледайте посева',
                    summary: `Днес е спокойно на ${field}.`,
                    actions: [{ field, action, priority: 'low' }],
                },
            },
        ],
    });

beforeEach(() => create.mockReset());

it('a block named «Поле ы» still gets a briefing, from one call', async () => {
    answers('Поле ы', 'Проверете Поле ы.');
    expect((await generateFieldBriefing(input('Поле ы')))?.actions[0].field).toBe('Поле ы');
    expect(create).toHaveBeenCalledTimes(1);
});

it('Russian the model wrote is still refused, on the same block', async () => {
    answers('Поле ы', 'Проверь растения, они выросли.');
    expect(await generateFieldBriefing(input('Поле ы'))).toBeNull();
});

it('a block name of the full permitted length is accepted', async () => {
    const long = 'Б'.repeat(255);
    answers(long, 'Проверете блока.');
    expect((await generateFieldBriefing(input(long)))?.actions[0].field).toBe(long);
});

it('English in a Bulgarian briefing is asked again once, then not shown', async () => {
    answers('Поле 1', 'Check the grain moisture.');
    expect(await generateFieldBriefing(input('Поле 1'))).toBeNull();
    expect(create).toHaveBeenCalledTimes(2);
});

it('tells the model where each crop is in its year', async () => {
    answers('Поле 1', 'Проверете блока.');
    await generateFieldBriefing({ ...input('Поле 1'), cropSeasons: ['wheat: sown 09-25 to 11-10'] });
    expect(create.mock.calls[0][0].messages[0].content).toContain('- wheat: sown 09-25 to 11-10');
});
