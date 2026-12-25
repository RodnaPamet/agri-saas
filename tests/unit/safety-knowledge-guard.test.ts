/**
 * The knowledge-answer guard and the disclaimer's language (#3505). Pure.
 */
import { guardKnowledgeAnswer } from '@/app-layer/ai/safety/knowledge-guard';
import {
    ADVISORY_DISCLAIMER,
    ADVISORY_DISCLAIMER_BG,
    SAFE_FALLBACK_ANSWER,
    SAFE_FALLBACK_ANSWER_BG,
    advisoryLocale,
    advisoryDisclaimer,
    safeFallbackAnswer,
} from '@/app-layer/ai/safety/disclaimer';
import type { RetrievedChunk } from '@/app-layer/ai/rag/retrieve';

const CHUNK = {
    id: 'c',
    source: 's',
    sourceType: 'TENANT',
    language: 'bg',
    text: 't',
    score: 1,
} as unknown as RetrievedChunk;

describe('advisoryLocale', () => {
    it('Cyrillic anywhere is Bulgarian', () => {
        expect(advisoryLocale('Каква е дозата?')).toBe('bg');
        expect(advisoryLocale('Roundup доза?')).toBe('bg');
    });
    it('Latin script with no Cyrillic is English', () => {
        expect(advisoryLocale('What dose per hectare?')).toBe('en');
    });
    it('Bulgarian typed in Latin letters is Bulgarian', () => {
        expect(advisoryLocale('kakva e dozata na raundap')).toBe('bg');
        expect(advisoryLocale('kolko ml na dekar')).toBe('bg');
    });
    it('neither script falls back to Bulgarian (a known user), not English', () => {
        expect(advisoryLocale('300 / 2 ?')).toBe('bg');
        expect(advisoryLocale('')).toBe('bg');
    });
    it('the helpers return the copy for each locale', () => {
        expect(advisoryDisclaimer('bg')).toBe(ADVISORY_DISCLAIMER_BG);
        expect(advisoryDisclaimer('en')).toBe(ADVISORY_DISCLAIMER);
        expect(safeFallbackAnswer('bg')).toBe(SAFE_FALLBACK_ANSWER_BG);
        expect(safeFallbackAnswer('en')).toBe(SAFE_FALLBACK_ANSWER);
        expect(ADVISORY_DISCLAIMER_BG).not.toBe(ADVISORY_DISCLAIMER);
    });
});

describe('guardKnowledgeAnswer', () => {
    // The passage holds the figure since 2026-12-24: it used to read «t», and
    // the answer was returned all the same.
    it('keeps a high-stakes answer verbatim when a cited passage holds its figure', () => {
        const dose = { ...CHUNK, text: 'Нормата е 300 мл на декар.' };
        const out = guardKnowledgeAnswer('Колко мл препарат на декар?', {
            answer: 'По 300 мл/дка [1]',
            sources: [dose],
        });
        expect(out).toEqual({
            answer: 'По 300 мл/дка [1]',
            sources: [dose],
            intent: 'dosage',
            refused: false,
            locale: 'bg',
            disclaimer: ADVISORY_DISCLAIMER_BG,
        });
    });

    it.each([
        ['an invented dose, uncited', 'Пръскайте с 900 мл/дка.', 'uncited'],
        ['an invented dose, cited', 'Пръскайте с 900 мл/дка [1].', 'unsupported-figure'],
        ['no citation at all', 'Следвайте етикета.', 'uncited'],
        ['an invented waiting period', 'Изчакайте 7 дни [1].', 'unsupported-figure'],
    ])('refuses a high-stakes answer with %s', (_why, answer, refusalReason) => {
        const out = guardKnowledgeAnswer('Каква е дозата на Фалкон?', { answer, sources: [CHUNK] });
        expect(out).toMatchObject({
            answer: SAFE_FALLBACK_ANSWER_BG,
            sources: [],
            intent: 'dosage',
            refused: true,
            refusalReason,
        });
    });

    // Every one of these was shown as an ordinary answer until 2026-12-25.
    it.each([
        ['Кога мога да бера ябълките след пръскане?', 'Изчаквателният период е 7 дни [1].'],
        ['Какво да правя след пръскането?', 'Карентният срок е 7 дни [1].'],
        ['Разкажи за пръскането на домати.', 'Берете 7 дни след пръскането [1].'],
        ['Кога мога да вляза в блока след пръскането?', 'Влезте след 2 дни [1].'],
        ['When can I pick the apples?', 'The waiting period is 7 days [1].'],
        ['Tell me about spraying apples.', 'Pick 7 days after spraying.'],
    ])('refuses an invented waiting period, however it is worded: «%s» → «%s»', (question, answer) => {
        const unrelated = { ...CHUNK, text: 'Ябълката се бере в сухо време. Apples are picked in dry weather.' };
        const out = guardKnowledgeAnswer(question, { answer, sources: [unrelated] });
        expect(out).toMatchObject({ refused: true, sources: [] });
        const holds = { ...CHUNK, text: answer.replace(/ \[1\]/, '') };
        expect(guardKnowledgeAnswer(question, { answer: `${answer.replace(/ \[1\]/, '')} [1]`, sources: [holds] }).refused).toBe(false);
    });

    it('a cited high-stakes answer with other numbers is kept', () => {
        const answer = 'Третира се до фаза 39, при температура 12-20 °C; дозата е на етикета [1].';
        const out = guardKnowledgeAnswer('Каква е дозата на Фалкон?', { answer, sources: [CHUNK] });
        expect(out).toMatchObject({ answer, sources: [CHUNK], refused: false });
    });

    it('a GENERAL question whose answer states an unsupported dose is refused as a dose', () => {
        const q = 'Как да се справя с листните въшки?';
        const refused = guardKnowledgeAnswer(q, { answer: 'Пръскайте с 50 мл/дка [1].', sources: [CHUNK] });
        // `dosage`, not `general`: the clients show the fallback by the intent.
        expect(refused).toMatchObject({ answer: SAFE_FALLBACK_ANSWER_BG, intent: 'dosage', refused: true });
        const period = guardKnowledgeAnswer(q, { answer: 'Карантинният срок е 3 дни [1].', sources: [CHUNK] });
        expect(period).toMatchObject({ intent: 'regulatory', refused: true, refusalReason: 'unsupported-figure' });

        const garden = guardKnowledgeAnswer(q, { answer: 'Преди цъфтеж внесете 30 г/м² амониева селитра [1].', sources: [CHUNK] });
        expect(garden).toMatchObject({ intent: 'dosage', refused: true, refusalReason: 'unsupported-figure' });

        const kept = guardKnowledgeAnswer(q, { answer: 'Обхождайте на 7 дни.', sources: [CHUNK] });
        expect(kept).toMatchObject({ answer: 'Обхождайте на 7 дни.', intent: 'general', refused: false });
    });

    it.each(['Фалкон 60 мл/дка след дъжд ще действа ли?', 'Законен ли е Дурсбан'])(
        'nothing found for a brand question still gets the safe fallback: %s',
        (q) => {
            const out = guardKnowledgeAnswer(q, { answer: 'x', sources: [], notInSources: true });
            expect(out).toMatchObject({ answer: SAFE_FALLBACK_ANSWER_BG, refused: true, refusalReason: 'not-in-sources' });
        },
    );

    it('the model\'s own "not in my sources" is no answer, whatever was retrieved', () => {
        const kb = { answer: "I don't have that in my sources.", sources: [CHUNK] };
        expect(guardKnowledgeAnswer('Каква е дозата на глифозат?', kb)).toMatchObject({
            answer: SAFE_FALLBACK_ANSWER_BG,
            sources: [],
            refused: true,
            refusalReason: 'not-in-sources',
        });
        expect(guardKnowledgeAnswer('Кога да сея пшеницата?', kb)).toMatchObject({
            answer: 'Нямам това в източниците си.',
            sources: [],
            intent: 'general',
            refused: false,
        });
    });

    describe('an explanation that ends in the fixed refusal says it in the language of the question', () => {
        const q = 'Кога да подхранвам пшеницата?';
        const guarded = (question: string, answer: string) => guardKnowledgeAnswer(question, { answer, sources: [CHUNK] });
        it.each([
            ['on a line of its own', 'Братенето е фаза 21–29 [1].\n\nI don\'t have that in my sources.', 'Братенето е фаза 21–29 [1].\n\nНямам това в източниците си.'],
            ['quoted, with blank lines after it', 'Братенето е фаза 21–29 [1].\n\n"I don’t have that in my sources."\n\n', 'Братенето е фаза 21–29 [1].\n\nНямам това в източниците си.'],
            ['after the last sentence', 'Братенето е фаза 21–29 [1]. I don\'t have that in my sources.', 'Братенето е фаза 21–29 [1]. Нямам това в източниците си.'],
            ['under a heading it answers', 'Сейте през октомври [1].\n\n**Норма:**\nI don\'t have that in my sources.', 'Сейте през октомври [1].\n\n**Норма:**\nНямам това в източниците си.'],
        ])('%s', (_how, answer, shown) => {
            const out = guarded(q, answer);
            expect(out.answer).toBe(shown);
            expect(out.sources).toEqual([CHUNK]);
        });

        it('a dose question still says the dose is not known', () => {
            const out = guarded('Каква е дозата на глифозат на декар?', 'Братенето е фаза 21–29 [1].\n\nI don\'t have that in my sources.');
            expect(out.answer).toContain('Нямам това в източниците си.');
        });

        it('an English answer, and an answer that ends in something else, are left as they are', () => {
            const english = 'Tillering is stage 21-29 [1].\n\nI don\'t have that in my sources.';
            expect(guarded('When do I feed the wheat?', english).answer).toBe(english);
            const other = 'I don\'t have that in my sources. Братенето е фаза 21–29 [1].';
            expect(guarded(q, other).answer).toBe(other);
        });
    });

    it('replaces a sourceless high-stakes answer with the safe fallback', () => {
        for (const q of [
            'Каква е дозата на декар?',
            'Може ли да смеся хербицид с фунгицид?',
            'Разрешен ли е от БАБХ?',
        ]) {
            const out = guardKnowledgeAnswer(q, { answer: "I don't have that in my sources.", sources: [] });
            expect({ q, answer: out.answer, refused: out.refused }).toEqual({
                q,
                answer: SAFE_FALLBACK_ANSWER_BG,
                refused: true,
            });
        }
    });

    it('a sourceless GENERAL answer is the knowledge base\'s own, not refused', () => {
        const out = guardKnowledgeAnswer('Кога да сея пшеницата?', {
            answer: "I don't have that in my sources.",
            sources: [],
        });
        expect(out.refused).toBe(false);
        expect(out.intent).toBe('general');
        // In the farmer's language: the model says it in English because code matches it.
        expect(out.answer).toBe('Нямам това в източниците си.');
        expect(out.disclaimer).toBe(ADVISORY_DISCLAIMER_BG);

        const english = guardKnowledgeAnswer('When do I sow wheat?', { answer: "I don't have that in my sources.", sources: [] });
        expect(english.answer).toBe("I don't have that in my sources.");
    });

    it('English questions get English copy', () => {
        const out = guardKnowledgeAnswer('What is the PHI?', { answer: 'x', sources: [] });
        expect(out.answer).toBe(SAFE_FALLBACK_ANSWER);
        expect(out.disclaimer).toBe(ADVISORY_DISCLAIMER);
    });
});
