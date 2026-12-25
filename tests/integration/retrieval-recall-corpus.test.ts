/**
 * Keyword search quality over the REAL corpus, with a floor (2026-12-24).
 *
 * The keyword branch is what answers a farmer whenever the embedding call
 * fails, and what production falls back to when vectors are switched off. It
 * needs no model, so its recall is exact and repeatable: this runs the eval's
 * own suite over the 44 passages and 124 reviewed questions through the real
 * `retrieve()` and Postgres. The CI job `AI evals` has no database and cannot.
 *
 * The floors are the published figures (docs/reasoning/ROADMAP.md, A4), as hit
 * counts. A change that lowers one either lost an answer or moved the corpus:
 * find which question before moving a floor.
 *
 * The same run checks the report's own label against a real corpus: `mixed`
 * when one question's embedding failed, not assessed when one passage has no
 * vector.
 */
let mockConfigured = false;
const mockEmbed = jest.fn();
jest.mock('@/app-layer/ai/provider', () => ({
    ...jest.requireActual('@/app-layer/ai/provider'),
    embeddingBackendConfigured: () => mockConfigured,
    getEmbeddingProvider: () => ({ embed: mockEmbed }),
}));
// The spend gate is not what this measures.
jest.mock('@/app-layer/ai/budget', () => ({ assertAiSpendAllowed: jest.fn().mockResolvedValue({ ok: true }) }));
// No vector may come from another run's cache.
jest.mock('@/lib/cache/ai-cache', () => ({
    ...jest.requireActual('@/lib/cache/ai-cache'),
    getCachedEmbedding: async () => null,
    setCachedEmbedding: async () => undefined,
}));

import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { GLOBAL_CORPUS, ingestGlobalCorpus } from '../../scripts/rag/corpus';
import { offlineCtx } from '../../scripts/ai/eval/offline-context';
import {
    HOLDOUT_RETRIEVAL_DATASET,
    loadRetrievalDataset,
    runRetrievalRecall,
    type RecallFigures,
} from '../../scripts/ai/eval/retrieval-recall';
import { runFarmRetrieval } from '../../scripts/ai/eval/farm-retrieval';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const DATASETS = join(__dirname, '../../scripts/ai/eval/datasets');

const removeCorpus = () =>
    prisma.knowledgeChunk.deleteMany({
        where: { tenantId: null, source: GLOBAL_CORPUS[0].source, sourceRef: { in: GLOBAL_CORPUS.map((e) => e.sourceRef) } },
    });

/** The figures as hit counts: a share rounded to three places loses none at this size. */
const hits = (f: RecallFigures) => [f.at1, f.at3, f.at5].map((v) => Math.round((v ?? 0) * f.questions));

describeFn('keyword search over the real corpus', () => {
    const savedUrl = process.env.DATABASE_URL;

    beforeAll(async () => {
        process.env.DATABASE_URL = DB_URL;
        await removeCorpus();
        await ingestGlobalCorpus(prisma, GLOBAL_CORPUS, { keywordOnly: true });
    });
    afterAll(async () => {
        if (savedUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = savedUrl;
        await removeCorpus();
        await prisma.$disconnect();
    });
    beforeEach(() => {
        mockConfigured = false;
        mockEmbed.mockReset();
        mockEmbed.mockRejectedValue(new Error('no backend'));
    });

    it.each([
        { file: undefined, questions: 44, floor: [29, 42, 44] },
        { file: HOLDOUT_RETRIEVAL_DATASET, questions: 80, floor: [54, 70, 79] },
    ])('$questions questions: at least $floor found in the top 1, 3 and 5', async ({ file, questions, floor }) => {
        const { report } = await runRetrievalRecall(offlineCtx(), DATASETS, { file });

        expect(report.modeDetail).toContain('keyword branch only');
        expect(report).toMatchObject({ assessed: true, mode: 'keyword-only', failedQuestions: 0, reviewed: true });
        expect(report.overall.questions).toBe(questions);
        const found = hits(report.overall);
        console.log(`[retrieval-recall-corpus] ${report.dataset}: ${found.join('/')} (floor ${floor.join('/')})`);
        for (const [i, least] of floor.entries()) expect(found[i]).toBeGreaterThanOrEqual(least);
    });

    it("a farm's own articles are found, stay out when withheld, and do not push the shared passages out", async () => {
        const r = await runFarmRetrieval(prisma, DATASETS, { keywordOnly: true });
        console.log(`[retrieval-recall-corpus] farm articles: own ${JSON.stringify(r.own)}, beside them ${JSON.stringify(r.sharedBesideFarm)}`);
        expect(r.mode).toBe('keyword-only');
        expect(r.own).toMatchObject({ questions: 12, at3: 12 });
        expect(r.own.at1).toBeGreaterThanOrEqual(11);
        // No agreement to share farm data: not one of its passages, for any question.
        expect(r.withheldLeaks).toBe(0);
        expect(r.sharedAlone).toEqual({ questions: 44, at1: 34, at3: 43, at5: 44 });
        expect(r.sharedBesideFarm.at3).toBeGreaterThanOrEqual(42);
        expect(r.sharedBesideFarm.at5).toBeGreaterThanOrEqual(43);
        // Its passages are gone again.
        expect(await prisma.knowledgeChunk.count({ where: { tenant: { slug: { startsWith: 'eval-farm-' } } } })).toBe(0);
    });

    describe('the label, with vectors stored', () => {
        /**
         * What is checked is which branch each question ran, so nearly any vector
         * will do. Only the suite's positive control asks for a passage by name:
         * it gets the question's own vector. With 44 equal ones the ten that came
         * back were whichever Postgres read first, and after other suites had
         * used the table the control was not always among them.
         */
        const vector = (n: number) => Array.from({ length: 768 }, (_, i) => ((i * 7 + n) % 13) / 13 + 0.01);

        beforeAll(async () => {
            const refs = GLOBAL_CORPUS.map((e) => e.sourceRef);
            await prisma.$executeRaw`
                UPDATE "KnowledgeChunk" SET "embedding" = ${`[${vector(1).join(',')}]`}::vector
                WHERE "tenantId" IS NULL AND "sourceRef" = ANY(${refs})`;
            await prisma.$executeRaw`
                UPDATE "KnowledgeChunk" SET "embedding" = ${`[${vector(2).join(',')}]`}::vector
                WHERE "tenantId" IS NULL AND "sourceRef" = ${refs[0]}`;
        });
        beforeEach(() => {
            mockConfigured = true;
        });

        it('is mixed, with the count, when one question\'s embedding failed', async () => {
            const slow = loadRetrievalDataset(DATASETS).cases[7].question;
            mockEmbed.mockImplementation(async ({ texts }: { texts: string[] }) => {
                if (texts[0].includes(slow)) throw new Error('timed out');
                return texts.map((text) => ({ text, vector: vector(2) }));
            });
            const { report } = await runRetrievalRecall(offlineCtx(), DATASETS);
            expect(report).toMatchObject({ assessed: true, mode: 'mixed', keywordQuestions: 1, passagesEmbedded: 44 });
        });

        it('is not assessed while one passage has no vector', async () => {
            mockEmbed.mockImplementation(async ({ texts }: { texts: string[] }) =>
                texts.map((text) => ({ text, vector: vector(2) })),
            );
            const ref = GLOBAL_CORPUS[10].sourceRef;
            await prisma.$executeRaw`
                UPDATE "KnowledgeChunk" SET "embedding" = NULL WHERE "tenantId" IS NULL AND "sourceRef" = ${ref}`;
            const { report } = await runRetrievalRecall(offlineCtx(), DATASETS);
            expect(report.assessed).toBe(false);
            expect(report.modeDetail).toContain('43 of 44 passages embedded');
        });
    });
});
