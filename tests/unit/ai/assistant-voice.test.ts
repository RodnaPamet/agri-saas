/** How Агрент speaks (owner, 2026-12-26). */
import { buildAssistantMessages } from '@/app-layer/ai/assistant/prompt';
import { VOICE_RULE } from '@/app-layer/ai/assistant/voice';
import { statesDose, statesPrescription } from '@/app-layer/ai/safety/prescriptions';

const messages = (over: Partial<Parameters<typeof buildAssistantMessages>[0]> = {}) =>
    buildAssistantMessages({ profile: null, history: '', screen: '', today: '2026-12-26', question: 'Какво е спешно?', farmData: true, ...over });

describe('the voice', () => {
    it('is in the constant prefix, for everybody, so the cache keeps one entry', () => {
        const prefixes = [messages(), messages({ farmData: false }), messages({ mayOnlyLook: true, today: '2027-01-01' })].map(([first]) => first.content);
        expect(new Set(prefixes).size).toBe(1);
        expect(prefixes[0]).toContain(VOICE_RULE);
    });

    it('holds no dose the model could repeat as the farm\'s', () => {
        for (const line of VOICE_RULE.split('\n')) {
            expect([line, statesDose(line) || statesPrescription(line)]).toEqual([line, false]);
        }
    });

    it('never outranks what must be said', () => {
        const [system] = messages();
        expect(VOICE_RULE).toMatch(/never remove what another rule requires you to say/);
        expect(system.content).toContain('traditionNotice');
        expect(system.content).toContain("Agrent's insurance partner");
    });

    it('names the empty phrases it is to do without', () => {
        for (const phrase of ['и много друго', 'С какво мога да помогна?', 'Разбира се']) expect(VOICE_RULE).toContain(phrase);
    });
});
