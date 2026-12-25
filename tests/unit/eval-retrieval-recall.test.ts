/**
 * Unit tests — the retrieval-recall eval suite (roadmap A4).
 *
 * Three parts. The DATASETS — the 44-question development set and the
 * 80-question holdout (2026-12-18) — each checked the same way: every label
 * names a passage the GLOBAL corpus holds and every passage is asked about,
 * checked directly against `GLOBAL_CORPUS`, not only through the suite's own
 * problem finder, so the finder cannot grade itself. The holdout is also held
 * APART from the development set (no copied or near-copied question). The
 * SCORER: recall@k on hand-built rankings, including the empty population,
 * which is "not assessed" (null), never 0. The SUITE's wiring: which dataset
 * it reads, the suite name and review status it reports, and that the prefix
 * length reaches retrieve() only when one is asked for.
 */
const mockRetrieve = jest.fn();
const mockKeywordOnlyFlagOn = jest.fn(() => Promise.resolve(false));
jest.mock('@/app-layer/ai/rag/retrieve', () => ({
    retrieve: (...a: unknown[]) => mockRetrieve(...a),
    keywordOnlyFlagOn: () => mockKeywordOnlyFlagOn(),
}));

// The embedding probe fails unless a test says otherwise. It only words the
// reason for a keyword-only run; the mode is what `retrieve()` reports.
const mockEmbed = jest.fn(() => Promise.reject(new Error('no backend')) as Promise<unknown>);
jest.mock('@/app-layer/ai/provider', () => ({
    getEmbeddingProvider: () => ({ embed: () => mockEmbed() }),
}));

// A fake corpus table: every GLOBAL passage present, ids derived from refs.
const mockPgQuery = jest.fn();
jest.mock('pg', () => ({
    Client: jest.fn().mockImplementation(() => ({
        connect: () => Promise.resolve(),
        query: (...a: unknown[]) => mockPgQuery(...a),
        end: () => Promise.resolve(),
    })),
}));

import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';
import { recallAtK, restrictRelevant, type RankedRetrieval } from '../../scripts/ai/eval/score';
import {
    DEFAULT_RETRIEVAL_DATASET,
    HOLDOUT_RETRIEVAL_DATASET,
    HOLDOUT_RETRIEVAL_SUITE,
    datasetReviewed,
    loadRetrievalDataset,
    recallReport,
    retrievalDatasetProblems,
    runRetrievalRecall,
    type RetrievalCase,
    type RetrievalDataset,
} from '../../scripts/ai/eval/retrieval-recall';
import { keywordTerms } from '@/app-layer/ai/rag/keyword-terms';
import { makeRequestContext } from '../helpers/make-context';

const DATASETS = join(__dirname, '../../scripts/ai/eval/datasets');
const read = (file: string) => JSON.parse(readFileSync(join(DATASETS, file), 'utf8')) as RetrievalDataset;
const dev = read(DEFAULT_RETRIEVAL_DATASET);
const holdout = read(HOLDOUT_RETRIEVAL_DATASET);

describe.each([
    [DEFAULT_RETRIEVAL_DATASET, dev],
    [HOLDOUT_RETRIEVAL_DATASET, holdout],
])('retrieval dataset %s', (_file, dataset) => {
    const corpusRefs = new Set(GLOBAL_CORPUS.map((e) => e.sourceRef));

    it('labels only sourceRefs the GLOBAL corpus holds', () => {
        const unknown = dataset.cases.flatMap((c) =>
            c.relevantRefs.filter((r) => !corpusRefs.has(r)).map((r) => `${c.id}:${r}`),
        );
        expect(unknown).toEqual([]);
        expect(dataset.cases.every((c) => c.relevantRefs.length > 0)).toBe(true);
    });

    it('asks at least one question of every corpus passage', () => {
        const covered = new Set(dataset.cases.flatMap((c) => c.relevantRefs));
        const uncovered = GLOBAL_CORPUS.map((e) => e.sourceRef).filter((r) => !covered.has(r));
        expect(uncovered).toEqual([]);
        // Positive control: the corpus is not empty, so "nothing uncovered"
        // is a statement about something.
        expect(GLOBAL_CORPUS.length).toBeGreaterThan(0);
    });

    it('labels a passage together with its translation', () => {
        // Either language is a correct retrieval, so a case naming one half
        // of a bg/en pair and not the other would undercount the other.
        const unpaired = dataset.cases.flatMap((c) =>
            c.relevantRefs
                .filter((r) => !c.relevantRefs.includes(r.replace(/^(bg|en)-/, (_m, l) => (l === 'bg' ? 'en-' : 'bg-'))))
                .map((r) => `${c.id}:${r}`),
        );
        expect(unpaired).toEqual([]);
    });

    it('asks in Bulgarian, with unique ids and a review status', () => {
        const ids = dataset.cases.map((c) => c.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const c of dataset.cases) {
            expect(c.language).toBe('bg');
            expect(c.question).toMatch(/[а-яА-Я]/);
            expect(c.labelledBy).toBeTruthy();
            expect(c.reviewStatus).toBeTruthy();
        }
    });

    it('agrees with the suite own problem finder', () => {
        expect(retrievalDatasetProblems(dataset)).toEqual([]);
    });
});

describe('retrieval-recall problem finder', () => {
    it('reports an unknown ref and an uncovered passage', () => {
        const broken: RetrievalDataset = {
            version: 1,
            cases: [
                {
                    id: 'x',
                    question: 'въпрос',
                    language: 'bg',
                    relevantRefs: ['no-such-ref'],
                    labelledBy: 'test',
                    reviewStatus: 'draft',
                },
            ],
        };
        const problems = retrievalDatasetProblems(broken);
        expect(problems).toContain('x: unknown sourceRef no-such-ref');
        expect(problems).toContain(`passage ${GLOBAL_CORPUS[0].sourceRef}: no question`);
    });
});

/*
 * The holdout exists to test the keyword prefix on questions it was not
 * chosen on, so a holdout question that copies a development question would
 * measure the tuning set again. Words are compared as the keyword branch's
 * own content terms at a five-letter prefix, so a copy that only changes
 * word endings or adds a stop word still counts as a copy. Jaccard overlap at
 * or above HOLDOUT_OVERLAP_MAX fails: the real data peaks well below it, and
 * the near-copy below sits well above it.
 */
const HOLDOUT_OVERLAP_MAX = 0.5;
const normalise = (q: string) => q.toLocaleLowerCase('bg').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const contentTerms = (q: string) => new Set(keywordTerms(q, { prefixLength: 5 }));
function overlap(a: string, b: string): number {
    const x = contentTerms(a);
    const y = contentTerms(b);
    const union = new Set([...x, ...y]);
    if (union.size === 0) return 0;
    return [...x].filter((t) => y.has(t)).length / union.size;
}
function tooClose(questions: readonly RetrievalCase[], against: readonly RetrievalCase[]): string[] {
    const found: string[] = [];
    for (const h of questions) {
        for (const d of against) {
            if (normalise(h.question) === normalise(d.question)) found.push(`${h.id} = ${d.id}`);
            else if (overlap(h.question, d.question) >= HOLDOUT_OVERLAP_MAX) found.push(`${h.id} ~ ${d.id}`);
        }
    }
    return found;
}

describe('retrieval holdout', () => {
    it('is 80 reviewed cases, distinct ids from the development set', () => {
        expect(holdout.cases).toHaveLength(80);
        // Reviewed by the owner on 2026-12-18 (3 reworded on his ruling, 77 as written).
        expect(holdout.cases.every((c) => c.reviewStatus === 'reviewed')).toBe(true);
        const devIds = new Set(dev.cases.map((c) => c.id));
        expect(holdout.cases.filter((c) => devIds.has(c.id))).toEqual([]);
    });

    it('copies no development question, even loosely', () => {
        expect(tooClose(holdout.cases, dev.cases)).toEqual([]);
    });

    it('the copy check catches a copied and a near-copied question', () => {
        const base = dev.cases.find((c) => c.id === 'wheat-bbch-01');
        expect(base).toBeDefined();
        const copy: RetrievalCase = { ...base!, id: 'copy' };
        const nearCopy: RetrievalCase = {
            ...base!,
            id: 'near',
            // Same question, endings and filler changed.
            question: 'Как ще позная, че пшеницата е във фаза 39 – какво се вижда по растенията?',
        };
        expect(tooClose([copy], dev.cases)).toEqual(['copy = wheat-bbch-01']);
        expect(tooClose([nearCopy], dev.cases)).toEqual(['near ~ wheat-bbch-01']);
        expect(overlap(nearCopy.question, base!.question)).toBeGreaterThanOrEqual(HOLDOUT_OVERLAP_MAX);
    });
});

describe('datasetReviewed', () => {
    it('reads both reviewed sets as reviewed', () => {
        expect(datasetReviewed(dev)).toBe(true);
        expect(datasetReviewed(holdout)).toBe(true);
    });

    it('is false when any one case is a draft, and for an empty dataset', () => {
        const oneDraft: RetrievalDataset = {
            version: 1,
            cases: dev.cases.map((c, i) => (i === 3 ? { ...c, reviewStatus: 'draft' } : c)),
        };
        expect(datasetReviewed(oneDraft)).toBe(false);
        expect(datasetReviewed({ version: 1, cases: [] })).toBe(false);
    });
});

describe('runRetrievalRecall wiring', () => {
    const ctx = makeRequestContext('ADMIN', { tenantId: 'eval-tenant' });
    const control = GLOBAL_CORPUS[0];
    const savedUrl = process.env.DATABASE_URL;

    /** The stored corpus: this build's text, the first `embedded` passages with a vector. */
    const storedRows = (embedded: number) =>
        GLOBAL_CORPUS.map((e, i) => ({
            id: `id-${e.sourceRef}`,
            sourceRef: e.sourceRef,
            embedded: i < embedded,
            textMd5: createHash('md5').update(e.text, 'utf8').digest('hex'),
        }));
    /** retrieve() finds the control passage and says which branch each question ran. */
    const retrieveRunning = (branchOf: (question: string) => 'hybrid' | 'keyword') =>
        mockRetrieve.mockImplementation(
            async (_ctx: unknown, o: { query: string; onBranch?: (b: 'hybrid' | 'keyword') => void }) => {
                o.onBranch?.(branchOf(o.query));
                return [{ id: `id-${control.sourceRef}` }];
            },
        );

    beforeEach(() => {
        mockRetrieve.mockReset();
        retrieveRunning(() => 'keyword');
        mockPgQuery.mockReset();
        mockPgQuery.mockResolvedValue({ rows: storedRows(0) });
        process.env.DATABASE_URL = 'postgresql://unit-test.invalid/none';
    });
    afterAll(() => {
        if (savedUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = savedUrl;
    });

    it('reads the holdout under its own suite name and reports it reviewed', async () => {
        const { report, cases } = await runRetrievalRecall(ctx, DATASETS, {
            file: HOLDOUT_RETRIEVAL_DATASET,
            suiteName: HOLDOUT_RETRIEVAL_SUITE,
        });
        expect(report.assessed).toBe(true);
        expect(report.mode).toBe('keyword-only');
        expect(report.suite).toBe(HOLDOUT_RETRIEVAL_SUITE);
        expect(report.dataset).toBe(HOLDOUT_RETRIEVAL_DATASET);
        expect(report.reviewed).toBe(true);
        expect(report.questions).toBe(80);
        expect(cases).toHaveLength(80);
        expect(new Set(cases.map((c) => c.suite))).toEqual(new Set([HOLDOUT_RETRIEVAL_SUITE]));
    });

    it('labels the run keyword-only, naming the flag, while the keyword-only flag is on (A5)', async () => {
        mockKeywordOnlyFlagOn.mockResolvedValueOnce(true);
        const { report } = await runRetrievalRecall(ctx, DATASETS);
        expect(report.mode).toBe('keyword-only');
        expect(report.modeDetail).toMatch(/ai\.keyword-only-retrieval flag is on/);
    });

    it('is hybrid when every question had a query vector, whatever a probe would answer', async () => {
        // The backend is down (the probe rejects) and the vectors come from the
        // query cache: the search is hybrid all the same.
        mockPgQuery.mockResolvedValue({ rows: storedRows(GLOBAL_CORPUS.length) });
        retrieveRunning(() => 'hybrid');
        const { report } = await runRetrievalRecall(ctx, DATASETS);
        expect(report).toMatchObject({
            assessed: true, mode: 'hybrid', keywordQuestions: 0, passagesEmbedded: GLOBAL_CORPUS.length,
        });
    });

    it('is mixed, with the count, when the embedder failed on some questions', async () => {
        mockPgQuery.mockResolvedValue({ rows: storedRows(GLOBAL_CORPUS.length) });
        mockEmbed.mockResolvedValueOnce([{ text: 'probe', vector: [] }]);
        const slow = dev.cases[5].question;
        retrieveRunning((q) => (q === slow ? 'keyword' : 'hybrid'));
        const { report, cases } = await runRetrievalRecall(ctx, DATASETS);
        expect(report).toMatchObject({ assessed: true, mode: 'mixed', keywordQuestions: 1 });
        expect(report.modeDetail).toContain(`1 of ${dev.cases.length} questions fell back`);
        expect(cases[5].detail).toMatch(/^\[keyword\]/);
        expect(cases[4].detail).toMatch(/^\[hybrid\]/);
    });

    it('is not assessed when questions were searched by vector over a half-embedded corpus', async () => {
        mockPgQuery.mockResolvedValue({ rows: storedRows(GLOBAL_CORPUS.length - 1) });
        retrieveRunning(() => 'hybrid');
        const { report, cases } = await runRetrievalRecall(ctx, DATASETS);
        expect(report).toMatchObject({ assessed: false, mode: null, passagesEmbedded: GLOBAL_CORPUS.length - 1 });
        expect(report.modeDetail).toContain(`${GLOBAL_CORPUS.length - 1} of ${GLOBAL_CORPUS.length} passages embedded`);
        expect(report.modeDetail).not.toContain('keyword branch only');
        expect(cases.every((c) => c.skipped)).toBe(true);
    });

    it('is keyword-only when the questions had vectors and no passage does', async () => {
        retrieveRunning(() => 'hybrid');
        const { report } = await runRetrievalRecall(ctx, DATASETS);
        expect(report).toMatchObject({ assessed: true, mode: 'keyword-only', keywordQuestions: dev.cases.length });
        expect(report.modeDetail).toContain(`0 of ${GLOBAL_CORPUS.length} passages carry an embedding`);
    });

    it('is not assessed when a stored passage is not the text the labels were reviewed for', async () => {
        const rows = storedRows(0);
        rows[3].textMd5 = createHash('md5').update('стар текст').digest('hex');
        mockPgQuery.mockResolvedValue({ rows });
        const { report } = await runRetrievalRecall(ctx, DATASETS);
        expect(report.assessed).toBe(false);
        expect(report.modeDetail).toContain(`1 of ${GLOBAL_CORPUS.length} stored passages differ`);
        expect(mockRetrieve).not.toHaveBeenCalled();
    });

    it('counts a question retrieve() failed on, and leaves it out of the figures', async () => {
        const broken = dev.cases[2].question;
        mockRetrieve.mockImplementation(
            async (_ctx: unknown, o: { query: string; onBranch?: (b: 'hybrid' | 'keyword') => void }) => {
                if (o.query === broken) throw new Error('statement timeout');
                o.onBranch?.('keyword');
                return [{ id: `id-${control.sourceRef}` }];
            },
        );
        const { report } = await runRetrievalRecall(ctx, DATASETS);
        expect(report.failedQuestions).toBe(1);
        expect(report.overall.questions).toBe(dev.cases.length - 1);
    });

    it('defaults to the reviewed development set', async () => {
        const { report } = await runRetrievalRecall(ctx, DATASETS);
        expect(report.suite).toBe('retrieval-recall');
        expect(report.dataset).toBe(DEFAULT_RETRIEVAL_DATASET);
        expect(report.reviewed).toBe(true);
        expect(report.questions).toBe(loadRetrievalDataset(DATASETS).cases.length);
    });

    it('reports a draft dataset unreviewed, assessed or not', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'recall-draft-'));
        try {
            const draft: RetrievalDataset = {
                ...holdout,
                cases: holdout.cases.map((c) => ({ ...c, reviewStatus: 'draft' })),
            };
            writeFileSync(join(dir, 'draft.json'), JSON.stringify(draft));
            const assessed = await runRetrievalRecall(ctx, dir, { file: 'draft.json' });
            expect(assessed.report.assessed).toBe(true);
            expect(assessed.report.reviewed).toBe(false);
            delete process.env.DATABASE_URL;
            const notAssessed = await runRetrievalRecall(ctx, dir, { file: 'draft.json' });
            expect(notAssessed.report.assessed).toBe(false);
            expect(notAssessed.report.reviewed).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('passes no prefix to retrieve() unless one is asked for', async () => {
        await runRetrievalRecall(ctx, DATASETS);
        expect(mockRetrieve).toHaveBeenCalled();
        for (const [, opts] of mockRetrieve.mock.calls) expect(opts).not.toHaveProperty('keywordPrefixLength');

        mockRetrieve.mockClear();
        const { report } = await runRetrievalRecall(ctx, DATASETS, { prefixLength: null });
        expect(report.prefixLength).toBeNull();
        expect(mockRetrieve).toHaveBeenCalled();
        for (const [, opts] of mockRetrieve.mock.calls) expect(opts).toHaveProperty('keywordPrefixLength', null);
    });
});

describe('recallAtK', () => {
    const cases: RankedRetrieval[] = [
        { relevant: ['a'], ranked: ['a', 'x', 'y'] }, // hit at 1
        { relevant: ['b', 'c'], ranked: ['x', 'y', 'c'] }, // hit at 3
        { relevant: ['d'], ranked: ['x', 'y', 'z', 'w', 'd'] }, // hit at 5
        { relevant: ['e'], ranked: [] }, // miss
    ];

    it('counts a question once its first relevant ref is within k', () => {
        expect(recallAtK(cases, 1)).toBe(0.25);
        expect(recallAtK(cases, 3)).toBe(0.5);
        expect(recallAtK(cases, 5)).toBe(0.75);
    });

    it('is null — not assessed — over an empty population', () => {
        expect(recallAtK([], 5)).toBeNull();
        // A question with no relevant ref is not in the population either.
        expect(recallAtK([{ relevant: [], ranked: ['a'] }], 5)).toBeNull();
    });

    it('refuses a k that is not a positive integer', () => {
        expect(() => recallAtK(cases, 0)).toThrow();
        expect(() => recallAtK(cases, 1.5)).toThrow();
    });

    it('splits by passage language without counting the other language', () => {
        const lang = (ref: string) => (ref.startsWith('bg-') ? 'bg' : 'en');
        const split: RankedRetrieval[] = [
            { relevant: ['bg-t', 'en-t'], ranked: ['en-t', 'bg-t'] },
            { relevant: ['bg-u', 'en-u'], ranked: ['x', 'y', 'z', 'w', 'q'] },
        ];
        expect(recallAtK(restrictRelevant(split, (r) => lang(r) === 'bg'), 1)).toBe(0);
        expect(recallAtK(restrictRelevant(split, (r) => lang(r) === 'en'), 1)).toBe(0.5);

        const report = recallReport(split, lang);
        expect(report.overall).toEqual({ at1: 0.5, at3: 0.5, at5: 0.5, questions: 2 });
        expect(report.byPassageLanguage.bg).toEqual({ at1: 0, at3: 0.5, at5: 0.5, questions: 2 });
        expect(report.byPassageLanguage.en.at1).toBe(0.5);
    });
});
