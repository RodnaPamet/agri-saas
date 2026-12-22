/**
 * POST /api/t/[tenantSlug]/knowledge/ask behind `ai.advisor-routing` (#3505).
 *
 * Mocks only what needs a database or a model: the tenant context, the flag,
 * the knowledge-base usecase and the advisor's audit sink. The REAL
 * `askAdvisor`, the real guard, the real classifier and the real disclaimer
 * run, so a Bulgarian dosage question with the flag ON is graded on what the
 * route actually returns.
 *
 * OFF is asserted as the exact pre-#3505 body: `{ answer, sources }` and not
 * one key more. That is the "unchanged behaviour" half, and a test that only
 * checked `answer` would pass with the advisor's optional members leaking.
 */
import { NextRequest } from 'next/server';

const getTenantCtxMock = jest.fn();
const isFeatureEnabledMock = jest.fn<Promise<boolean>, unknown[]>();
const askKnowledgeBaseMock = jest.fn();
const auditMock = jest.fn<Promise<void>, unknown[]>(async () => undefined);

// The AI-consent gate (owner ruling 2026-12-21) reads the person's row; this
// suite is about the route past that gate, so the person has agreed.
// tests/unit/ai-consent-route.test.ts covers the gate itself.
jest.mock('@/lib/legal/ai-consent', () => ({
    ...jest.requireActual('@/lib/legal/ai-consent'),
    assertAiConsent: jest.fn(async () => ({ extraData: true })),
}));

jest.mock('@/app-layer/context', () => ({
    __esModule: true,
    getTenantCtx: (...a: unknown[]) => getTenantCtxMock(...a),
}));
jest.mock('@/lib/feature-flags', () => ({
    __esModule: true,
    isFeatureEnabled: (...a: unknown[]) => isFeatureEnabledMock(...a),
}));
jest.mock('@/app-layer/usecases/rag', () => ({
    __esModule: true,
    askKnowledgeBase: (...a: unknown[]) => askKnowledgeBaseMock(...a),
}));
jest.mock('@/app-layer/ai/safety/advisor', () => {
    const actual = jest.requireActual('@/app-layer/ai/safety/advisor') as Record<string, unknown>;
    return { ...actual, auditAdvisoryEvent: (...a: unknown[]) => auditMock(...a) };
});
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: {}, prisma: {} }));

import { POST } from '@/app/api/t/[tenantSlug]/knowledge/ask/route';
import { makeRequestContext } from '../helpers/make-context';
import {
    ADVISORY_DISCLAIMER,
    ADVISORY_DISCLAIMER_BG,
    SAFE_FALLBACK_ANSWER_BG,
} from '@/app-layer/ai/safety/disclaimer';
import { NO_SOURCES_ANSWER } from '@/app-layer/ai/rag/build-context';
import { assertAiConsent } from '@/lib/legal/ai-consent';

const CHUNK = {
    id: 'c1',
    source: 'Knowledge base: Глифозат',
    sourceType: 'TENANT',
    language: 'bg',
    text: 'Дозата е 300 мл/дка.',
    score: 0.9,
};

function call(query: string) {
    const req = new NextRequest('http://localhost/api/t/acme/knowledge/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query }),
    });
    return POST(req, { params: Promise.resolve({ tenantSlug: 'acme' }) });
}

const ctx = makeRequestContext('EDITOR');

beforeEach(() => {
    jest.clearAllMocks();
    getTenantCtxMock.mockResolvedValue(ctx);
});

describe('flag OFF — the route is the knowledge base, unchanged', () => {
    beforeEach(() => isFeatureEnabledMock.mockResolvedValue(false));

    it('returns exactly { answer, sources } from askKnowledgeBase', async () => {
        askKnowledgeBaseMock.mockResolvedValue({ answer: 'Отговор [1]', sources: [CHUNK] });
        const res = await call('Каква е дозата на глифозат на декар?');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual({
            answer: 'Отговор [1]',
            sources: [{ id: 'c1', source: CHUNK.source, sourceType: 'TENANT', language: 'bg' }],
        });
        expect(Object.keys(body).sort()).toEqual(['answer', 'sources']);
        expect(auditMock).not.toHaveBeenCalled();
    });

    it('reads the flag by its literal key with the caller', async () => {
        askKnowledgeBaseMock.mockResolvedValue({ answer: 'x', sources: [] });
        await call('Кога да сея?');
        expect(isFeatureEnabledMock).toHaveBeenCalledWith('ai.advisor-routing', ctx.userId);
    });

    it('a high-stakes question with no sources keeps the plain "not in my sources"', async () => {
        askKnowledgeBaseMock.mockResolvedValue({ answer: NO_SOURCES_ANSWER, sources: [] });
        const body = await (await call('Каква е дозата на декар?')).json();
        expect(body).toEqual({ answer: NO_SOURCES_ANSWER, sources: [] });
    });
});

describe('flag ON — the route goes through the safety advisor', () => {
    beforeEach(() => isFeatureEnabledMock.mockResolvedValue(true));

    it('a Bulgarian dosage question gets its intent and the Bulgarian disclaimer, answer unchanged', async () => {
        askKnowledgeBaseMock.mockResolvedValue({ answer: 'Отговор [1]', sources: [CHUNK] });
        const res = await call('Каква е дозата на глифозат на декар?');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual({
            answer: 'Отговор [1]',
            sources: [{ id: 'c1', source: CHUNK.source, sourceType: 'TENANT', language: 'bg' }],
            intent: 'dosage',
            disclaimer: ADVISORY_DISCLAIMER_BG,
        });
        // SAME retrieval and answer: askKnowledgeBase ran once, with the query.
        expect(askKnowledgeBaseMock).toHaveBeenCalledTimes(1);
        expect(askKnowledgeBaseMock.mock.calls[0][1]).toBe('Каква е дозата на глифозат на декар?');
        expect(auditMock).not.toHaveBeenCalled();
    });

    it('a Bulgarian high-stakes question with no sources gets the Bulgarian safe fallback, audited', async () => {
        askKnowledgeBaseMock.mockResolvedValue({ answer: NO_SOURCES_ANSWER, sources: [] });
        const body = await (await call('Какъв е карантинният срок на препарата?')).json();
        expect(body).toEqual({
            answer: SAFE_FALLBACK_ANSWER_BG,
            sources: [],
            intent: 'regulatory',
            disclaimer: ADVISORY_DISCLAIMER_BG,
        });
        expect(auditMock).toHaveBeenCalledTimes(1);
        expect(auditMock.mock.calls[0][1]).toBe('AI_ADVISORY_REFUSED');
        expect(auditMock.mock.calls[0][2]).toBe('regulatory');
    });

    it('a general question keeps the knowledge base answer, with the disclaimer', async () => {
        askKnowledgeBaseMock.mockResolvedValue({ answer: NO_SOURCES_ANSWER, sources: [] });
        const body = await (await call('When should I plant tomatoes?')).json();
        expect(body).toEqual({
            answer: NO_SOURCES_ANSWER,
            sources: [],
            intent: 'general',
            disclaimer: ADVISORY_DISCLAIMER,
        });
        expect(auditMock).not.toHaveBeenCalled();
    });
});

/*
 * The farm's OWN articles are searched only with the second switch on: the
 * excerpts go to the AI provider with the question. Both branches of the
 * route forward the scope the consent gate returned.
 */
describe('own articles follow «Асистентът да вижда данните на стопанството»', () => {
    it.each([
        [false, false],
        [false, true],
        [true, false],
        [true, true],
    ])('advisor flag %s, extraData %s', async (flag, extraData) => {
        isFeatureEnabledMock.mockResolvedValue(flag);
        jest.mocked(assertAiConsent).mockResolvedValueOnce({ extraData });
        askKnowledgeBaseMock.mockResolvedValue({ answer: 'x', sources: [] });
        await call('Кога да сея?');
        expect(askKnowledgeBaseMock.mock.calls[0][2]).toEqual({ includeOwn: extraData });
    });
});
