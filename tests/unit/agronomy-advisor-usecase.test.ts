/**
 * Unit test — the agronomy-advisor usecase (#3505).
 *
 * `askAdvisor` must run the knowledge base's own retrieval and answer — it
 * calls `askKnowledgeBase` with the caller's ctx, query and options — and
 * then apply the guard. Injected through its deps seam, so no database or
 * model is involved.
 */
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: {}, prisma: {} }));

const mockInfo = jest.fn();
jest.mock('@/lib/observability/logger', () => ({
    logger: { info: (...a: unknown[]) => mockInfo(...a), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { makeRequestContext } from '../helpers/make-context';
import { askAdvisor, type AskAdvisorDeps } from '@/app-layer/usecases/agronomy-advisor';
import {
    ADVISORY_DISCLAIMER,
    SAFE_FALLBACK_ANSWER,
    SAFE_FALLBACK_ANSWER_BG,
} from '@/app-layer/ai/safety/disclaimer';

const ctx = makeRequestContext('ADMIN');

function deps(kb: { answer: string; sources: never[] | unknown[] }) {
    const askKnowledgeBase = jest.fn(async () => kb);
    const audit = jest.fn(async (..._args: unknown[]) => undefined);
    return { askKnowledgeBase, audit, seam: { askKnowledgeBase, audit } as unknown as AskAdvisorDeps };
}

describe('askAdvisor usecase', () => {
    it('forwards ctx, query and options to askKnowledgeBase, keeping its answer', async () => {
        const chunk = { id: 'c', source: 's', sourceType: 'TENANT', language: 'en', text: 'Follow the label.', score: 1 };
        const d = deps({ answer: 'grounded [1]', sources: [chunk] });
        const opts = { topK: 3 };
        const out = await askAdvisor(ctx, 'What dose per hectare?', opts, d.seam);
        expect(d.askKnowledgeBase).toHaveBeenCalledWith(ctx, 'What dose per hectare?', opts);
        expect(out.answer).toBe('grounded [1]');
        expect(out.intent).toBe('dosage');
        expect(out.refused).toBe(false);
        expect(out.disclaimer).toBe(ADVISORY_DISCLAIMER);
        expect(d.audit).not.toHaveBeenCalled();
    });

    it('defaults opts to an empty object', async () => {
        const d = deps({ answer: 'y', sources: [] });
        await askAdvisor(ctx, 'general tip?', undefined, d.seam);
        expect(d.askKnowledgeBase).toHaveBeenCalledWith(ctx, 'general tip?', {});
    });

    it('audits a high-stakes refusal and returns the safe fallback', async () => {
        const d = deps({ answer: "I don't have that in my sources.", sources: [] });
        const out = await askAdvisor(ctx, 'Can I tank mix this herbicide with a fungicide?', {}, d.seam);
        expect(out.refused).toBe(true);
        expect(out.answer).toBe(SAFE_FALLBACK_ANSWER);
        expect(d.audit).toHaveBeenCalledWith(ctx, 'AI_ADVISORY_REFUSED', 'chemical-mixing', expect.any(String));
    });

    it.each([
        ["I don't have that in my sources.", 'the retrieved sources do not answer a high-stakes query'],
        ['Пръскайте с 900 мл/дка [1].', 'the answer stated an amount or waiting period that no cited source holds'],
        ['Пръскайте смело.', 'the answer cited none of its sources'],
    ])('sources were retrieved and the answer is «%s»: refused, with one audit naming why', async (answer, detail) => {
        const chunk = { id: 'c', source: 's', sourceType: 'EXTERNAL', language: 'bg', text: 'Братене.', score: 1 };
        const d = deps({ answer, sources: [chunk] });
        const out = await askAdvisor(ctx, 'Каква е дозата на Фалкон на декар?', {}, d.seam);
        expect(out).toMatchObject({ answer: SAFE_FALLBACK_ANSWER_BG, sources: [], refused: true });
        expect(d.audit.mock.calls).toEqual([[ctx, 'AI_ADVISORY_REFUSED', 'dosage', detail]]);
    });

    it('tells an empty retrieval from passages that did not answer', async () => {
        const none = deps({ answer: "I don't have that in my sources.", sources: [] });
        await askAdvisor(ctx, 'What dose?', {}, none.seam);
        expect(none.audit).toHaveBeenCalledWith(ctx, 'AI_ADVISORY_REFUSED', 'dosage', 'no sources for high-stakes query');

        const declined = deps({ answer: "I don't have that in my sources.", sources: [] });
        declined.askKnowledgeBase.mockResolvedValue({
            answer: "I don't have that in my sources.", sources: [], notInSources: true,
        } as never);
        await askAdvisor(ctx, 'What dose?', {}, declined.seam);
        expect(declined.audit).toHaveBeenCalledWith(
            ctx, 'AI_ADVISORY_REFUSED', 'dosage', 'the retrieved sources do not answer a high-stakes query',
        );
    });

    // One line per answer, so a run of the log says how often answers are
    // refused and from what search (A5.2) without saying what was asked.
    it.each([
        ['Кога се жъне пшеницата?', 'При суха зърнена маса [1].', { outcome: 'answered', intent: 'general', sources: 1 }],
        ['Каква е дозата на Фалкон?', 'Пръскайте с 900 мл/дка [1].', { outcome: 'refused', refusalReason: 'unsupported-figure', intent: 'dosage', sources: 1 }],
        ['Кога се жъне пшеницата?', "I don't have that in my sources.", { outcome: 'no_answer', intent: 'general', sources: 1 }],
    ])('%s / %s is one log line with no text', async (question, answer, fields) => {
        const chunk = { id: 'c', source: 's', sourceType: 'EXTERNAL', language: 'bg', text: 'Жътва.', score: 1 };
        const d = deps({ answer, sources: [chunk] });
        d.askKnowledgeBase.mockResolvedValue({ answer, sources: [chunk], searchMode: 'keyword' } as never);
        mockInfo.mockReset();
        const out = await askAdvisor(ctx, question, {}, d.seam);
        expect(out.searchMode).toBe('keyword');
        expect(mockInfo.mock.calls).toEqual([
            ['advisor answer', { component: 'advisor', tenantId: ctx.tenantId, searchMode: 'keyword', durationMs: expect.any(Number), ...fields }],
        ]);
        expect(JSON.stringify(mockInfo.mock.calls)).not.toContain(question);
    });
});
