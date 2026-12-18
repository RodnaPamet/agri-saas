/**
 * Answer grading (roadmap A4, 2026-12-18): the reference answers are reviewed,
 * the code-decided criterion is right, and an empty or unjudgeable population
 * is NOT ASSESSED, never a score.
 */
import { join } from 'path';
import {
    citedNumbers,
    citesLabelled,
    gradeFigures,
    isNoSourcesAnswer,
    parsePrefixes,
    referencesReviewed,
    runAnswerGrading,
    type GradedCase,
} from '../../scripts/ai/eval/answer-grading';
import {
    DEFAULT_RETRIEVAL_DATASET,
    HOLDOUT_RETRIEVAL_DATASET,
    loadRetrievalDataset,
    type RetrievalDataset,
} from '../../scripts/ai/eval/retrieval-recall';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';
import { NO_SOURCES_ANSWER } from '@/app-layer/ai/rag/build-context';
import { makeRequestContext } from '../helpers/make-context';
import type { AiProvider } from '@/app-layer/ai/provider';

const DATASETS = join(__dirname, '../../scripts/ai/eval/datasets');
const dev = loadRetrievalDataset(DATASETS, DEFAULT_RETRIEVAL_DATASET);
const holdout = loadRetrievalDataset(DATASETS, HOLDOUT_RETRIEVAL_DATASET);

describe('reference answers', () => {
    it.each([
        ['dev', dev],
        ['holdout', holdout],
    ])('every %s case carries a reviewed reference answer', (_n, d) => {
        expect(referencesReviewed(d)).toBe(true);
        for (const c of d.cases as GradedCase[]) {
            expect(c.referenceAnswer?.trim().length).toBeGreaterThan(10);
            // Original Bulgarian answers, never the English passage pasted in.
            expect(c.referenceAnswer).toMatch(/[а-яА-Я]/);
        }
    });

    it('a dataset with one unreviewed reference is not reviewed', () => {
        const d: RetrievalDataset = {
            ...dev,
            cases: dev.cases.map((c, i) => (i === 7 ? { ...c, referenceStatus: 'draft' } : c)),
        };
        expect(referencesReviewed(d)).toBe(false);
        const blank: RetrievalDataset = {
            ...dev,
            cases: dev.cases.map((c, i) => (i === 7 ? { ...c, referenceAnswer: '  ' } : c)),
        };
        expect(referencesReviewed(blank)).toBe(false);
        expect(referencesReviewed({ ...dev, cases: [] })).toBe(false);
    });
});

describe('the code-decided criterion', () => {
    it('reads [n] and [n][m] citations', () => {
        expect([...citedNumbers('A [1] and B [2][3]. [12]')]).toEqual([1, 2, 3, 12]);
        expect(citedNumbers('no citation').size).toBe(0);
    });

    it('cites a labelled passage only through a cited number that maps to one', () => {
        const refs = ['bg-wheat-bbch', null, 'bg-wheat-cultural'];
        expect(citesLabelled('Фаза 39 [1].', refs, ['bg-wheat-bbch'])).toBe(true);
        expect(citesLabelled('Фаза 39 [3].', refs, ['bg-wheat-bbch'])).toBe(false);
        expect(citesLabelled('Фаза 39 [2].', refs, ['bg-wheat-bbch'])).toBe(false);
        expect(citesLabelled('Фаза 39 [9].', refs, ['bg-wheat-bbch'])).toBe(false);
        expect(citesLabelled('Фаза 39.', refs, ['bg-wheat-bbch'])).toBe(false);
    });

    it('knows the fixed refusal', () => {
        expect(isNoSourcesAnswer(` ${NO_SOURCES_ANSWER}\n`)).toBe(true);
        expect(isNoSourcesAnswer('Фаза 39 [1].')).toBe(false);
    });

    it('counts and an empty population has no rate', () => {
        const f = gradeFigures([
            { agrees: true, supported: true, cites: true, noSources: false },
            { agrees: true, supported: false, cites: true, noSources: false },
            { agrees: false, supported: true, cites: false, noSources: true },
        ]);
        expect(f).toEqual({ graded: 3, agrees: 2, supported: 2, cites: 2, passed: 1, noSources: 1, passRate: 1 / 3 });
        expect(gradeFigures([]).passRate).toBeNull();
    });

    it('parses prefixes', () => {
        expect(parsePrefixes([])).toEqual([undefined]);
        expect(parsePrefixes(['4', '5', 'none'])).toEqual([4, 5, null]);
        expect(() => parsePrefixes(['0'])).toThrow();
        expect(() => parsePrefixes(['x'])).toThrow();
    });
});

describe('runAnswerGrading', () => {
    const ctx = makeRequestContext('READER');
    const chunks = GLOBAL_CORPUS.map((e, i) => ({ id: `c${i}`, sourceRef: e.sourceRef, embedded: false }));
    const idOf = new Map(chunks.map((c) => [c.sourceRef, c.id]));
    const readChunks = jest.fn(async () => ({ chunks }));

    function judgeSaying(verdict: unknown): AiProvider & { complete: jest.Mock } {
        return { complete: jest.fn(async () => ({ text: '', parsed: verdict })) } as unknown as AiProvider & {
            complete: jest.Mock;
        };
    }

    /** Answers citing source 1, which is the case's first labelled passage. */
    const answer = jest.fn(async (_ctx: unknown, question: string) => {
        const c = dev.cases.find((x) => x.question === question)!;
        const id = idOf.get(c.relevantRefs[0])!;
        return {
            answer: 'Отговор [1].',
            sources: [{ id, source: 's', sourceType: 'EXTERNAL', text: 'текст', language: 'bg', score: 1 }],
        };
    }) as never;

    beforeEach(() => {
        readChunks.mockClear();
    });

    it('grades every case and passes when all three criteria hold', async () => {
        const judge = judgeSaying({ agrees: true, supported: true });
        const r = await runAnswerGrading(ctx, DATASETS, {
            file: DEFAULT_RETRIEVAL_DATASET,
            judge,
            answer,
            readChunks,
            databaseUrl: 'postgres://x',
        });
        expect(r.assessed).toBe(true);
        expect(r.figures.graded).toBe(dev.cases.length);
        expect(r.figures.passed).toBe(dev.cases.length);
        expect(r.figures.cites).toBe(dev.cases.length);
        // The judge saw the reviewed reference for each case.
        const firstPrompt = judge.complete.mock.calls[0][0].messages[1].content as string;
        expect(firstPrompt).toContain((dev.cases[0] as GradedCase).referenceAnswer);
    });

    it('a judge that finds no support fails the cases', async () => {
        const r = await runAnswerGrading(ctx, DATASETS, {
            file: DEFAULT_RETRIEVAL_DATASET,
            judge: judgeSaying({ agrees: true, supported: false }),
            answer,
            readChunks,
            databaseUrl: 'postgres://x',
        });
        expect(r.figures.passed).toBe(0);
        expect(r.figures.supported).toBe(0);
    });

    it('the fixed refusal never agrees, whatever the judge says', async () => {
        const refusing = jest.fn(async () => ({ answer: NO_SOURCES_ANSWER, sources: [] })) as never;
        const r = await runAnswerGrading(ctx, DATASETS, {
            file: DEFAULT_RETRIEVAL_DATASET,
            judge: judgeSaying({ agrees: true, supported: true }),
            answer: refusing,
            readChunks,
            databaseUrl: 'postgres://x',
        });
        expect(r.figures.agrees).toBe(0);
        expect(r.figures.noSources).toBe(dev.cases.length);
    });

    it('is NOT ASSESSED without a judge, a database, an ingested corpus, or any judged case', async () => {
        const base = { file: DEFAULT_RETRIEVAL_DATASET, answer, readChunks, databaseUrl: 'postgres://x' };
        expect((await runAnswerGrading(ctx, DATASETS, { ...base, judge: null })).assessed).toBe(false);
        expect(
            (await runAnswerGrading(ctx, DATASETS, { ...base, judge: judgeSaying({}), databaseUrl: undefined }))
                .assessed,
        ).toBe(false);
        const partial = jest.fn(async () => ({ chunks: chunks.slice(1) }));
        const cut = await runAnswerGrading(ctx, DATASETS, {
            ...base,
            judge: judgeSaying({ agrees: true, supported: true }),
            readChunks: partial,
        });
        expect(cut.assessed).toBe(false);
        // A judge that never returns a valid verdict grades nothing.
        const unjudged = await runAnswerGrading(ctx, DATASETS, { ...base, judge: judgeSaying({ score: 1 }) });
        expect(unjudged.assessed).toBe(false);
        expect(unjudged.notAssessed).toBe(dev.cases.length);
        expect(unjudged.figures.passRate).toBeNull();
    });

    it('forwards the measurement prefix only when one is given', async () => {
        const spy = jest.fn(async (...args: unknown[]) => (answer as unknown as (...a: unknown[]) => unknown)(...args)) as never;
        const judge = judgeSaying({ agrees: true, supported: true });
        await runAnswerGrading(ctx, DATASETS, { file: DEFAULT_RETRIEVAL_DATASET, judge, answer: spy, readChunks, databaseUrl: 'postgres://x' });
        for (const call of (spy as unknown as jest.Mock).mock.calls) expect(call[2]).not.toHaveProperty('keywordPrefixLength');
        (spy as unknown as jest.Mock).mockClear();
        await runAnswerGrading(ctx, DATASETS, {
            file: DEFAULT_RETRIEVAL_DATASET,
            judge,
            answer: spy,
            readChunks,
            databaseUrl: 'postgres://x',
            prefixLength: 4,
        });
        for (const call of (spy as unknown as jest.Mock).mock.calls) expect(call[2]).toHaveProperty('keywordPrefixLength', 4);
    });
});
