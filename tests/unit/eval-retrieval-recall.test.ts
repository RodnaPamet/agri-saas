/**
 * Unit tests — the retrieval-recall eval suite (roadmap A4).
 *
 * Two halves. The DATASET: every label must name a passage the GLOBAL corpus
 * holds, and every passage must be asked about — checked here directly against
 * `GLOBAL_CORPUS`, not only through the suite's own problem finder, so the
 * finder cannot grade itself. The SCORER: recall@k on hand-built rankings,
 * including the empty population, which is "not assessed" (null), never 0.
 */
jest.mock('@/app-layer/ai/rag/retrieve', () => ({ retrieve: jest.fn() }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';
import { recallAtK, restrictRelevant, type RankedRetrieval } from '../../scripts/ai/eval/score';
import {
    recallReport,
    retrievalDatasetProblems,
    type RetrievalDataset,
} from '../../scripts/ai/eval/retrieval-recall';

const dataset = JSON.parse(
    readFileSync(join(__dirname, '../../scripts/ai/eval/datasets/retrieval-recall.json'), 'utf8'),
) as RetrievalDataset;

describe('retrieval-recall dataset', () => {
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

    it('the problem finder reports an unknown ref and an uncovered passage', () => {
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
