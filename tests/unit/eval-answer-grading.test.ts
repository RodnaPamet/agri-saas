/**
 * Answer grading (roadmap A4, 2026-12-18): the reference answers are reviewed,
 * the code-decided criterion is right, and an empty or unjudgeable population
 * is NOT ASSESSED, never a score.
 */
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    answerLanguage,
    citesLabelled,
    failureLabel,
    gradeFigures,
    referencesReviewed,
    runAnswerGrading,
    type CaseGrade,
    type GradedCase,
    type TranscriptEntry,
} from '../../scripts/ai/eval/answer-grading';
import {
    DEFAULT_RETRIEVAL_DATASET,
    ENGLISH_DATASET,
    HOLDOUT_RETRIEVAL_DATASET,
    loadRetrievalDataset,
    type RetrievalDataset,
} from '../../scripts/ai/eval/retrieval-recall';
import { SpendGuard, answerReserveMicros, judgeReserveMicros } from '../../scripts/ai/eval/spend';
import { routeTask } from '@/app-layer/ai/routing';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';
import { isNoSourcesAnswer, NO_SOURCES_ANSWER } from '@/app-layer/ai/rag/build-context';
import type { AskKnowledgeBaseOptions } from '@/app-layer/usecases/rag';
import { makeRequestContext } from '../helpers/make-context';
import type { AiProvider } from '@/app-layer/ai/provider';
import { codedForbidden, RateLimitedError } from '@/lib/errors/types';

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
    it('cites a labelled passage only through a cited number that maps to one', () => {
        const refs = ['bg-wheat-bbch', null, 'bg-wheat-cultural'];
        expect(citesLabelled('Фаза 39 [1].', refs, ['bg-wheat-bbch'])).toBe(true);
        expect(citesLabelled('Фаза 39 [3].', refs, ['bg-wheat-bbch'])).toBe(false);
        expect(citesLabelled('Фаза 39 [2].', refs, ['bg-wheat-bbch'])).toBe(false);
        expect(citesLabelled('Фаза 39 [9].', refs, ['bg-wheat-bbch'])).toBe(false);
        expect(citesLabelled('Фаза 39.', refs, ['bg-wheat-bbch'])).toBe(false);
        // Read as the product's own guard reads them.
        expect(citesLabelled('Фаза 39 [2, 3].', refs, ['bg-wheat-cultural'])).toBe(true);
        expect(citesLabelled('Фаза 39 [2-3].', refs, ['bg-wheat-cultural'])).toBe(true);
    });

    it('knows the fixed refusal', () => {
        expect(isNoSourcesAnswer(` ${NO_SOURCES_ANSWER}\n`)).toBe(true);
        expect(isNoSourcesAnswer('Фаза 39 [1].')).toBe(false);
    });

    it('counts and an empty population has no rate', () => {
        const cost = (answerTokens: number | null): Pick<CaseGrade, 'answerTokens' | 'answerCostMicros'> => ({
            answerTokens,
            answerCostMicros: answerTokens === null ? null : answerTokens * 3,
        });
        const f = gradeFigures([
            { id: 'a', agrees: true, supported: true, cites: true, noSources: false, sameLanguage: true, ...cost(100) },
            { id: 'b', agrees: true, supported: false, cites: true, noSources: false, sameLanguage: false, ...cost(200) },
            { id: 'c', agrees: false, supported: true, cites: false, noSources: true, sameLanguage: null, ...cost(null) },
        ]);
        expect(f).toEqual({
            graded: 3, agrees: 2, supported: 2, cites: 2, passed: 1, noSources: 1, passRate: 1 / 3,
            otherLanguage: 1,
            // Over the two answers that reported tokens, never the third as zero.
            meanAnswerTokens: 150, meanAnswerCostMicros: 450,
        });
        expect(gradeFigures([])).toMatchObject({ passRate: null, meanAnswerTokens: null, meanAnswerCostMicros: null });
    });

    it('tells the language of an answer by its letters', () => {
        expect(answerLanguage('Фаза 39 по BBCH [1].')).toBe('bg');
        expect(answerLanguage('Check the БАБХ register first [1].')).toBe('en');
        expect(answerLanguage('12–14 % [1]')).toBeNull();
    });
});

describe('runAnswerGrading', () => {
    const ctx = makeRequestContext('READER');
    const chunks = GLOBAL_CORPUS.map((e, i) => ({
        id: `c${i}`,
        sourceRef: e.sourceRef,
        embedded: true,
        textMd5: createHash('md5').update(e.text, 'utf8').digest('hex'),
    }));
    const idOf = new Map(chunks.map((c) => [c.sourceRef, c.id]));
    const readChunks = jest.fn(async () => ({ chunks }));

    function judgeSaying(verdict: unknown): AiProvider & { complete: jest.Mock } {
        return { complete: jest.fn(async () => ({ text: '', parsed: verdict })) } as unknown as AiProvider & {
            complete: jest.Mock;
        };
    }

    /** Answers citing source 1, which is the case's first labelled passage. */
    const answer = jest.fn(async (_ctx: unknown, question: string, opts: AskKnowledgeBaseOptions) => {
        opts.measure!.onBranch('hybrid');
        opts.measure!.onAnswered({ model: 'model-a', cacheHit: false, usage: undefined });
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

    it('says what it measured: branch, fallbacks, answer models, judge, and each case', async () => {
        const failover = dev.cases[4].question;
        const slow = dev.cases[6].question;
        const spy = jest.fn(async (c: unknown, q: string, o: AskKnowledgeBaseOptions) => {
            const res = await (answer as unknown as (...a: unknown[]) => Promise<unknown>)(c, q, o);
            if (q === slow) o.measure!.onBranch('keyword');
            if (q === failover) o.measure!.onAnswered({ model: 'model-b', cacheHit: false, usage: undefined });
            return res;
        }) as never;
        const r = await runAnswerGrading(ctx, DATASETS, {
            file: DEFAULT_RETRIEVAL_DATASET,
            judge: judgeSaying({ agrees: true, supported: true }),
            judgeModel: 'judge-model',
            answer: spy,
            readChunks,
            databaseUrl: 'postgres://x',
        });
        const n = dev.cases.length;
        expect(r.retrieval).toEqual({ mode: 'mixed', hybrid: n - 1, keyword: 1 });
        expect(r.passagesEmbedded).toEqual({ embedded: chunks.length, of: chunks.length });
        expect(r.answerModels).toEqual({ 'model-a': n - 1, 'model-b': 1 });
        expect(r.cachedAnswers).toBe(0);
        expect(r.judge).toBe('judge-model');
        expect(r.cases.map((c) => c.id)).toEqual(dev.cases.map((c) => c.id));
        // Ids and grades only: nothing asked, answered or read leaves the module.
        const json = JSON.stringify(r);
        for (const c of dev.cases as GradedCase[]) {
            expect(json).not.toContain(c.question);
            expect(json).not.toContain(c.referenceAnswer);
        }
        expect(json).not.toContain('Отговор');
    });

    it('tallies unassessed cases by code or class, never by message', async () => {
        const secret = 'postgres://user:pass@host'; // pragma: allowlist secret — a made-up URL, to prove it is never printed
        const failing = jest.fn(async (c: unknown, q: string, o: unknown) => {
            if (q === dev.cases[0].question) throw codedForbidden('AI_BUDGET_EXCEEDED', secret);
            if (q === dev.cases[1].question) throw new RateLimitedError(secret);
            if (q === dev.cases[2].question) throw Object.assign(new TypeError(secret), { status: 529 });
            return (answer as unknown as (...a: unknown[]) => unknown)(c, q, o);
        }) as never;
        const judge = judgeSaying({ agrees: true, supported: true });
        judge.complete.mockResolvedValueOnce({ text: '', parsed: null });
        judge.complete.mockRejectedValueOnce(new RangeError(secret));
        const r = await runAnswerGrading(ctx, DATASETS, {
            file: DEFAULT_RETRIEVAL_DATASET,
            judge,
            answer: failing,
            readChunks,
            databaseUrl: 'postgres://x',
        });
        expect(r.notAssessedReasons).toEqual({
            AI_BUDGET_EXCEEDED: 1,
            [new RateLimitedError('x').code]: 1,
            'TypeError 529': 1,
            'judge: no valid verdict': 1,
            'judge: RangeError': 1,
        });
        expect(r.notAssessed).toBe(5);
        expect(r.cases).toHaveLength(dev.cases.length - 5);
        expect(JSON.stringify(r)).not.toContain(secret);
        expect(failureLabel('text')).toBe('unknown');
    });

    it('is NOT ASSESSED over a stored passage of another text, or a half-embedded corpus', async () => {
        const base = {
            file: DEFAULT_RETRIEVAL_DATASET,
            answer,
            databaseUrl: 'postgres://x',
            judge: judgeSaying({ agrees: true, supported: true }),
        };
        const edited = await runAnswerGrading(ctx, DATASETS, {
            ...base,
            readChunks: async () => ({ chunks: chunks.map((c, i) => (i === 2 ? { ...c, textMd5: 'x' } : c)) }),
        });
        expect(edited).toMatchObject({ assessed: false, reason: expect.stringContaining('1 of') });
        (answer as unknown as jest.Mock).mockClear();
        const partial = await runAnswerGrading(ctx, DATASETS, {
            ...base,
            readChunks: async () => ({ chunks: chunks.map((c, i) => ({ ...c, embedded: i > 0 })) }),
        });
        expect(partial).toMatchObject({ assessed: false, reason: expect.stringContaining('passages embedded') });
        // Stopped at the first answer, not after paying for all of them.
        expect(answer).toHaveBeenCalledTimes(1);
    });

    it('shows the judge the CITED passages alone, and an uncited answer is not supported', async () => {
        const answering = (text: string) =>
            jest.fn(async (_c: unknown, _q: string, o: AskKnowledgeBaseOptions) => {
                o.measure!.onBranch('hybrid');
                const source = (n: number) => ({ id: `c${n}`, source: 's', sourceType: 'EXTERNAL', text: `пасаж-${n}`, language: 'bg', score: 1 });
                return { answer: text, sources: [source(1), source(2), source(3)] };
            }) as never;
        const run = async (text: string) => {
            const judge = judgeSaying({ agrees: true, supported: true });
            const r = await runAnswerGrading(ctx, DATASETS, {
                file: DEFAULT_RETRIEVAL_DATASET, judge, answer: answering(text), readChunks, databaseUrl: 'postgres://x',
            });
            return { r, shown: judge.complete.mock.calls[0][0].messages[1].content as string };
        };
        const cited = await run('Отговор [2].');
        expect(cited.shown).toContain('[2] пасаж-2');
        expect(cited.shown).not.toContain('пасаж-1');
        expect(cited.shown).not.toContain('пасаж-3');
        expect(cited.r.figures.supported).toBe(dev.cases.length);
        const uncited = await run('Отговор без източник.');
        expect(uncited.shown).toContain('(none)');
        // The judge said yes; there was nothing for it to have checked.
        expect(uncited.r.figures.supported).toBe(0);
    });

    it('reports the language, the tokens and the cost of each answer', async () => {
        const { model } = routeTask('rag-answer');
        const usage = { promptTokens: 1000, completionTokens: 100, totalTokens: 1100 };
        const inEnglish = dev.cases[2].question;
        const spy = jest.fn(async (c: unknown, q: string, o: AskKnowledgeBaseOptions) => {
            const res = await (answer as unknown as (...a: unknown[]) => Promise<{ answer: string }>)(c, q, o);
            o.measure!.onAnswered({ model, cacheHit: false, usage });
            return q === inEnglish ? { ...res, answer: 'Stage 39 [1].' } : res;
        }) as never;
        const r = await runAnswerGrading(ctx, DATASETS, {
            file: DEFAULT_RETRIEVAL_DATASET, judge: judgeSaying({ agrees: true, supported: true }), answer: spy, readChunks, databaseUrl: 'postgres://x',
        });
        expect(r.figures.otherLanguage).toBe(1);
        expect(r.cases.filter((x) => x.sameLanguage === false).map((x) => x.id)).toEqual([dev.cases[2].id]);
        expect(r.figures.meanAnswerTokens).toBe(1100);
        expect(r.figures.meanAnswerCostMicros).toBeGreaterThan(0);
        expect(r.cases[0].answerCostMicros).toBe(r.figures.meanAnswerCostMicros);
    });

    it('stops before a question that could pass the limit, and says how many it did not ask', async () => {
        const { model } = routeTask('rag-answer');
        const worst = answerReserveMicros() + judgeReserveMicros(model);
        // The stubs report no usage, so each question is charged its worst case.
        const spend = new SpendGuard((worst * 3.5) / 1e6);
        (answer as unknown as jest.Mock).mockClear();
        const r = await runAnswerGrading(ctx, DATASETS, {
            file: DEFAULT_RETRIEVAL_DATASET, judge: judgeSaying({ agrees: true, supported: true }), judgeModel: model,
            answer, readChunks, databaseUrl: 'postgres://x', spend,
        });
        expect(answer).toHaveBeenCalledTimes(3);
        expect(r.figures.graded).toBe(3);
        expect(r.notRunAtSpendLimit).toBe(dev.cases.length - 3);
        expect(spend.spentMicros).toBeLessThanOrEqual(spend.limitMicros);
    });

    it('grades draft references only when asked to, and marks the report unreviewed', async () => {
        // The shipped set is reviewed, so its drafts are made here.
        const english = loadRetrievalDataset(DATASETS, ENGLISH_DATASET);
        const dir = mkdtempSync(join(tmpdir(), 'draft-references-'));
        const cases = english.cases.map((c) => ({ ...c, reviewStatus: 'draft', referenceStatus: 'draft' }));
        writeFileSync(join(dir, ENGLISH_DATASET), JSON.stringify({ ...english, cases }));
        const base = {
            file: ENGLISH_DATASET, judge: judgeSaying({ agrees: true, supported: true }), readChunks, databaseUrl: 'postgres://x',
            answer: jest.fn(async (_c: unknown, _q: string, o: AskKnowledgeBaseOptions) => {
                o.measure!.onBranch('hybrid');
                return { answer: 'Stage 39 [1].', sources: [{ id: 'c0', source: 's', sourceType: 'EXTERNAL', text: 't', language: 'en', score: 1 }] };
            }) as never,
        };
        expect(await runAnswerGrading(ctx, dir, base)).toMatchObject({ assessed: false, reviewed: false });
        const entries: TranscriptEntry[] = [];
        const r = await runAnswerGrading(ctx, dir, {
            ...base, allowDraftReferences: true, preference: 'route', onTranscript: (e) => entries.push(e),
        });
        rmSync(dir, { recursive: true, force: true });
        expect(r).toMatchObject({ assessed: true, reviewed: false, figures: { graded: 20, otherLanguage: 0 } });
        // The live route passes no language.
        for (const call of (base.answer as unknown as jest.Mock).mock.calls) expect(call[2]).not.toHaveProperty('language');
        expect(entries).toHaveLength(20);
        expect(entries[0]).toMatchObject({
            id: english.cases[0].id, question: english.cases[0].question, referenceReviewed: false, cited: [{ number: 1, text: 't' }],
        });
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
