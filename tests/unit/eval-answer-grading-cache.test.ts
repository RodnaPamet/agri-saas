/**
 * A second grading run is a second SAMPLE. The answer path is cacheable (no
 * temperature, one fixed eval tenant, an hour's TTL), so without the bypass a
 * repeat run graded the first one's stored answers and its spread meant
 * nothing. The real routing and response cache run here, over a map-backed
 * Redis and a counting provider.
 */
jest.mock('@/env', () => ({
    env: {
        ANTHROPIC_API_KEY: 'unused',
        AI_API_KEY: 'unused',
        AI_BASE_URL: 'http://localhost:11434/v1',
        AI_BACKEND: 'ollama',
        AI_MODEL: 'local-model',
        AI_EMBED_MODEL: 'local-embedder',
    },
}));
jest.mock('@/lib/billing/entitlements', () => ({
    assertAiTierAllowed: jest.fn().mockResolvedValue(undefined),
    AI_TIER_ORDER: ['cheap', 'standard', 'premium'],
}));
jest.mock('@/app-layer/ai/budget', () => ({
    assertAiBudget: jest.fn().mockResolvedValue({
        used: 0, limit: null, remaining: null, softWarn: false, mode: 'SELFHOSTED',
    }),
}));
jest.mock('@/lib/rate-limit/aiRateLimit', () => ({ assertAiRateLimit: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/app-layer/ai/usage', () => ({ recordAiUsage: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: unknown, cb: (db: unknown) => Promise<unknown>) => cb({})),
}));

const mockStore = new Map<string, string>();
jest.mock('@/lib/redis', () => {
    const client = () => ({
        get: async (k: string) => mockStore.get(k) ?? null,
        set: async (k: string, v: string) => {
            mockStore.set(k, v);
            return 'OK';
        },
    });
    return { getRedis: () => null, getCacheRedis: client };
});

const mockAnswer = jest.fn(async () => ({
    text: 'Отговор [1].',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
}));
jest.mock('@/app-layer/ai/provider/claude-provider', () => ({
    ClaudeProvider: class {
        backend = 'claude';
        complete = mockAnswer;
    },
}));

// Retrieval returns the same sources in the same order, which is what makes two
// runs' prompts identical.
jest.mock('@/app-layer/ai/rag/retrieve', () => ({
    retrieve: async (_ctx: unknown, o: { onBranch?: (b: string) => void }) => {
        o.onBranch?.('keyword');
        return [{ id: 'c0', source: 's', sourceType: 'EXTERNAL', text: 'пасаж', language: 'bg', score: 1 }];
    },
    keywordOnlyFlagOn: async () => false,
}));

import { createHash } from 'crypto';
import { join } from 'path';
import { askKnowledgeBase } from '@/app-layer/usecases/rag';
import type { AiProvider } from '@/app-layer/ai/provider';
import { runAnswerGrading } from '../../scripts/ai/eval/answer-grading';
import { offlineCtx } from '../../scripts/ai/eval/offline-context';
import { DEFAULT_RETRIEVAL_DATASET, loadRetrievalDataset } from '../../scripts/ai/eval/retrieval-recall';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';

const DATASETS = join(__dirname, '../../scripts/ai/eval/datasets');
const N = loadRetrievalDataset(DATASETS).cases.length;
const chunks = GLOBAL_CORPUS.map((e, i) => ({
    id: `c${i}`,
    sourceRef: e.sourceRef,
    embedded: false,
    textMd5: createHash('md5').update(e.text, 'utf8').digest('hex'),
}));
const grade = () =>
    runAnswerGrading(offlineCtx(), DATASETS, {
        file: DEFAULT_RETRIEVAL_DATASET,
        judge: { complete: async () => ({ text: '', parsed: { agrees: true, supported: true } }) } as unknown as AiProvider,
        readChunks: async () => ({ chunks }),
        databaseUrl: 'postgres://x',
    });

describe('answer grading and the response cache', () => {
    beforeEach(() => {
        mockStore.clear();
        mockAnswer.mockClear();
    });

    it('asks the model again on a second run, and stores nothing', async () => {
        expect((await grade()).figures.graded).toBe(N);
        const second = await grade();
        expect(mockAnswer).toHaveBeenCalledTimes(2 * N);
        expect(second.cachedAnswers).toBe(0);
        expect(Object.values(second.answerModels)).toEqual([N]);
        expect(mockStore.size).toBe(0);
    });

    it('the cache is live here: a product question asked twice reaches the model once', async () => {
        await askKnowledgeBase(offlineCtx(), 'Кога се жъне пшеницата?');
        await askKnowledgeBase(offlineCtx(), 'Кога се жъне пшеницата?');
        expect(mockAnswer).toHaveBeenCalledTimes(1);
    });
});
