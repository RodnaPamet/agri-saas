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
    it('keeps a grounded high-stakes answer verbatim and stamps the disclaimer', () => {
        const out = guardKnowledgeAnswer('Колко мл препарат на декар?', {
            answer: 'По 300 мл/дка [1]',
            sources: [CHUNK],
        });
        expect(out).toEqual({
            answer: 'По 300 мл/дка [1]',
            sources: [CHUNK],
            intent: 'dosage',
            refused: false,
            locale: 'bg',
            disclaimer: ADVISORY_DISCLAIMER_BG,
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
        expect(out.answer).toBe("I don't have that in my sources.");
        expect(out.disclaimer).toBe(ADVISORY_DISCLAIMER_BG);
    });

    it('English questions get English copy', () => {
        const out = guardKnowledgeAnswer('What is the PHI?', { answer: 'x', sources: [] });
        expect(out.answer).toBe(SAFE_FALLBACK_ANSWER);
        expect(out.disclaimer).toBe(ADVISORY_DISCLAIMER);
    });
});
