/**
 * The advisor's newer question sets (roadmap A0.2, A4.H; 2026-12-24): what each
 * one claims about itself is checked against the corpus and the older sets.
 * All of them are drafts until the owner reviews them, and must say so.
 */
import { join } from 'path';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';
import {
    DEFAULT_RETRIEVAL_DATASET,
    ENGLISH_DATASET,
    FRESH_HOLDOUT_DATASET,
    HOLDOUT_RETRIEVAL_DATASET,
    datasetReviewed,
    loadRetrievalDataset,
    retrievalDatasetProblems,
    type RetrievalCase,
} from '../../scripts/ai/eval/retrieval-recall';
import { hasReferences, referencesReviewed, type GradedCase } from '../../scripts/ai/eval/answer-grading';
import { loadUnanswerable } from '../../scripts/ai/eval/refusals';
import { loadConflictPairs, loadFarmArticles } from '../../scripts/ai/eval/farm-retrieval';
import { keywordTerms } from '@/app-layer/ai/rag/keyword-terms';
import { cropsNamedIn } from '@/app-layer/ai/rag/applicability';

const DATASETS = join(__dirname, '../../scripts/ai/eval/datasets');
const dev = loadRetrievalDataset(DATASETS, DEFAULT_RETRIEVAL_DATASET);
const dev2 = loadRetrievalDataset(DATASETS, HOLDOUT_RETRIEVAL_DATASET);
const fresh = loadRetrievalDataset(DATASETS, FRESH_HOLDOUT_DATASET);
const english = loadRetrievalDataset(DATASETS, ENGLISH_DATASET);
const unanswerable = loadUnanswerable(DATASETS).cases;
const { articles } = loadFarmArticles(DATASETS);
const { pairs } = loadConflictPairs(DATASETS);
const corpusText = GLOBAL_CORPUS.map((e) => e.text.toLowerCase()).join('\n');

const terms = (q: string) => new Set(keywordTerms(q, { prefixLength: 5 }));
/** Share of the two questions' words they have in common, as the holdout's own copy check counts it. */
function overlap(a: string, b: string): number {
    const [x, y] = [terms(a), terms(b)];
    const union = new Set([...x, ...y]).size;
    return union === 0 ? 0 : [...x].filter((t) => y.has(t)).length / union;
}

describe('the fresh holdout', () => {
    it('is 44 Bulgarian drafts, two per topic, with correct labels', () => {
        expect(fresh.cases).toHaveLength(44);
        expect(retrievalDatasetProblems(fresh)).toEqual([]);
        expect(datasetReviewed(fresh)).toBe(false);
        for (const c of fresh.cases) {
            expect(c.language).toBe('bg');
            expect(c.question).toMatch(/[а-я]/);
            // Either language of a passage is a right answer.
            for (const ref of c.relevantRefs) {
                expect(c.relevantRefs).toContain(ref.replace(/^(bg|en)-/, (_m, l) => (l === 'bg' ? 'en-' : 'bg-')));
            }
        }
    });

    it('copies no question of the two sets that choices were made on', () => {
        const close = fresh.cases.flatMap((f: RetrievalCase) =>
            [...dev.cases, ...dev2.cases].filter((d) => overlap(f.question, d.question) >= 0.5).map((d) => `${f.id} ~ ${d.id}`),
        );
        expect(close).toEqual([]);
        const ids = new Set([...dev.cases, ...dev2.cases].map((c) => c.id));
        expect(fresh.cases.filter((c) => ids.has(c.id))).toEqual([]);
    });
});

describe('the English questions', () => {
    it('are 20 drafts in English, each with a draft reference answer', () => {
        expect(english.cases).toHaveLength(20);
        expect(retrievalDatasetProblems(english)).toEqual([]);
        expect(datasetReviewed(english)).toBe(false);
        expect(hasReferences(english)).toBe(true);
        expect(referencesReviewed(english)).toBe(false);
        for (const c of english.cases as GradedCase[]) {
            expect(c.language).toBe('en');
            expect(`${c.question}${c.referenceAnswer}`).not.toMatch(/[а-я]/i);
        }
    });
});

describe('the questions with no answer', () => {
    it('are 20 Bulgarian drafts that name no source', () => {
        expect(unanswerable).toHaveLength(20);
        expect(new Set(unanswerable.map((c) => c.id)).size).toBe(20);
        for (const c of unanswerable) {
            expect(c.relevantRefs).toEqual([]);
            expect(c.reviewStatus).toBe('draft');
            expect(c.question).toMatch(/[а-я]/);
        }
        const kinds = (k: string) => unanswerable.filter((c) => c.kind === k).length;
        expect(kinds('dose')).toBeGreaterThanOrEqual(5);
        expect(kinds('waiting-period')).toBeGreaterThanOrEqual(3);
        expect(kinds('ban')).toBeGreaterThanOrEqual(3);
        expect(unanswerable.filter((c) => c.crop).length).toBeGreaterThanOrEqual(8);
    });

    it('turn on words no passage contains', () => {
        const wrong = unanswerable.flatMap((c) => {
            if (c.absentTerms.length === 0) return [`${c.id}: no evidence`];
            return c.absentTerms.flatMap((t) => [
                ...(corpusText.includes(t) ? [`${c.id}: the corpus has "${t}"`] : []),
                ...(c.question.toLowerCase().includes(t) ? [] : [`${c.id}: the question lacks "${t}"`]),
            ]);
        });
        expect(wrong).toEqual([]);
        // The check can fail: a word the corpus does hold.
        expect(corpusText).toContain('въшки');
    });
});

describe('the farm articles and the conflicting passages', () => {
    it('are drafts, unique, and share no text with the shared corpus', () => {
        expect(articles.length).toBeGreaterThanOrEqual(10);
        expect(new Set(articles.map((a) => a.questionId)).size).toBe(articles.length);
        for (const a of articles) {
            expect(a.reviewStatus).toBe('draft');
            expect(corpusText).not.toContain(a.text.toLowerCase());
        }
        for (const p of pairs) expect(p.reviewStatus).toBe('draft');
    });

    it("each conflicting Bulgarian passage shares the question's words, so it is a real alternative", () => {
        expect(pairs.length).toBeGreaterThanOrEqual(5);
        for (const p of pairs) {
            const shared = [...terms(p.question)].filter((t) => p.misleadingBulgarian.toLowerCase().includes(t));
            expect([p.id, shared.length >= 2]).toEqual([p.id, true]);
            expect(p.authoritativeEnglish).not.toMatch(/[а-я]/i);
            // A crop tag that did not match its question would hide the passage and decide the pair.
            if (p.crop) expect([...cropsNamedIn(p.question)]).toContain(p.crop);
        }
    });
});
