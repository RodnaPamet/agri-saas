/** The answer to «В коя фенофаза?» is acted on, not asked for again (#4123). */
import { buildAssistantMessages, stageAskedContext } from '@/app-layer/ai/assistant/prompt';
import { renderWindow } from '@/app-layer/usecases/assistant-conversation';

const said = (...turns: [role: 'user' | 'assistant', content: string][]) =>
    renderWindow(turns.map(([role, content]) => ({ role, content })));
const ASKED = said(['user', 'Торих Юг 1 с карбамид'], ['assistant', 'В каква фенофаза беше царевицата на Юг 1?']);

it('says so only right after the question', () => {
    expect(stageAskedContext(ASKED)).toMatch(/phenophaseUnknown.*Do not ask it again/s);
    expect(stageAskedContext('')).toBeNull();
    expect(stageAskedContext(said(['user', 'В коя фенофаза се тори?'], ['assistant', 'Най-често в братене.']))).toBeNull();
    // It was asked, answered and done: what comes now is another matter.
    expect(stageAskedContext(said(['assistant', 'В коя фенофаза беше?'], ['user', 'братене'], ['assistant', 'Подготвих записа, фенофаза братене.']))).toBeNull();
    // The person's own question about stages is not the assistant's.
    expect(stageAskedContext(said(['assistant', 'Здравейте.'], ['user', 'коя фенофаза?']))).toBeNull();
});

it('stands just before the day and the question, and never without the farm\'s records', () => {
    const build = (farmData: boolean) => buildAssistantMessages({
        profile: null, history: ASKED, screen: '', today: '2026-12-31', question: 'Не знам', farmData, mayOnlyLook: false, operator: false,
    });
    expect(build(true).at(-3)?.content).toBe(stageAskedContext(ASKED));
    expect(build(false).map((m) => String(m.content)).join()).not.toContain('phenophaseUnknown');
});
