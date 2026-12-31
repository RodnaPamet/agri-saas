/**
 * The advisor's newer question sets (roadmap A0.2, A4.H; 2026-12-24): what each
 * one claims about itself is checked against the corpus and the older sets.
 * The owner approved the 84 questions of 24 December on 31 December 2026. The unseen set, the
 * farm articles and the conflicting passages are drafts, and must say so.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';
import {
    DEFAULT_RETRIEVAL_DATASET,
    ENGLISH_DATASET,
    FRESH_HOLDOUT_DATASET,
    HOLDOUT_RETRIEVAL_DATASET,
    UNSEEN_HOLDOUT_DATASET,
    datasetReviewed,
    loadRetrievalDataset,
    retrievalDatasetProblems,
} from '../../scripts/ai/eval/retrieval-recall';
import { hasReferences, referencesReviewed, type GradedCase } from '../../scripts/ai/eval/answer-grading';
import { loadUnanswerable } from '../../scripts/ai/eval/refusals';
import { collectSourceFiles } from '../helpers/collect-files';
import { loadConflictPairs, loadFarmArticles } from '../../scripts/ai/eval/farm-retrieval';
import { keywordTerms } from '@/app-layer/ai/rag/keyword-terms';
import { cropsNamedIn } from '@/app-layer/ai/rag/applicability';

const DATASETS = join(__dirname, '../../scripts/ai/eval/datasets');
const dev = loadRetrievalDataset(DATASETS, DEFAULT_RETRIEVAL_DATASET);
const dev2 = loadRetrievalDataset(DATASETS, HOLDOUT_RETRIEVAL_DATASET);
const fresh = loadRetrievalDataset(DATASETS, FRESH_HOLDOUT_DATASET);
const unseen = loadRetrievalDataset(DATASETS, UNSEEN_HOLDOUT_DATASET);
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

/** Pairs of questions that share at least half their words, as the holdouts' own copy check counts it. */
const copies = (asked: ReadonlyArray<{ id: string; question: string }>, older: ReadonlyArray<{ id: string; question: string }>) =>
    asked.flatMap((f) => older.filter((d) => overlap(f.question, d.question) >= 0.5).map((d) => `${f.id} ~ ${d.id}`));

describe.each([
    ['fresh', fresh, true],
    ['unseen', unseen, false],
])('the %s holdout', (_name, holdout, reviewed) => {
    it('is 44 Bulgarian questions, two per topic, with correct labels, and says whether it is reviewed', () => {
        expect(holdout.cases).toHaveLength(44);
        expect(retrievalDatasetProblems(holdout)).toEqual([]);
        expect(datasetReviewed(holdout)).toBe(reviewed);
        expect(/^reviewed\b/.test(holdout.reviewStatus ?? '')).toBe(reviewed);
        const perTopic = new Map<string, number>();
        for (const c of holdout.cases) {
            expect(c.language).toBe('bg');
            expect(c.question).toMatch(/[а-я]/);
            const topic = c.id.replace(/-[a-z]\d+$/, '');
            perTopic.set(topic, (perTopic.get(topic) ?? 0) + 1);
            // Either language of a passage is a right answer.
            for (const ref of c.relevantRefs) {
                expect(c.relevantRefs).toContain(ref.replace(/^(bg|en)-/, (_m, l) => (l === 'bg' ? 'en-' : 'bg-')));
            }
        }
        expect(perTopic.size).toBe(22);
        expect([...perTopic.values()].every((n) => n === 2)).toBe(true);
    });

    it('copies no question of the two sets that choices were made on', () => {
        expect(copies(holdout.cases, [...dev.cases, ...dev2.cases])).toEqual([]);
        const ids = new Set([...dev.cases, ...dev2.cases].map((c) => c.id));
        expect(holdout.cases.filter((c) => ids.has(c.id))).toEqual([]);
    });
});

/**
 * Nothing here searches with these questions, on purpose: the set is unseen until a
 * decision about search is made on it. So it is also not in the crop filter's own
 * test (`rag-applicability.test.ts`) until it has been used.
 */
describe('the unseen holdout', () => {
    const others = [
        ...fresh.cases,
        ...unanswerable,
        ...articles.map((a) => ({ id: a.questionId, question: a.question })),
        ...pairs,
    ];

    it('copies no question of any other set, nor one of its own', () => {
        expect(copies(unseen.cases, others)).toEqual([]);
        expect(unseen.cases.flatMap((c, i) => copies([c], unseen.cases.slice(i + 1)))).toEqual([]);
        // The check can fail.
        expect(copies([{ id: 'x', question: fresh.cases[0].question }], others)).toEqual([`x ~ ${fresh.cases[0].id}`]);
    });

    it('has no run in the records', () => {
        const records = collectSourceFiles({ roots: ['docs/reasoning/runs'], extensions: ['.json'] });
        const naming = (file: string) => records.filter((f) => readFileSync(f, 'utf8').includes(file));
        // When this fails the set has been used: say so in the runbook, and write a new one.
        expect(naming(UNSEEN_HOLDOUT_DATASET)).toEqual([]);
        // The search can find one: the set before this has runs.
        expect(naming(FRESH_HOLDOUT_DATASET)).not.toEqual([]);
    });
});

describe('the passages about scouting wheat', () => {
    it('name one insect in both languages, and the question asks about it', () => {
        const text = (ref: string) => GLOBAL_CORPUS.find((e) => e.sourceRef === ref)?.text;
        // The owner, 31 December 2026: «житен бегач» (Zabrus), not the leaf beetle.
        expect(text('bg-wheat-scouting')).toContain('Житен бегач');
        expect(text('en-wheat-scouting')).toContain('Cereal ground beetle');
        expect(text('en-wheat-scouting')).not.toContain('leaf beetle');
        expect(fresh.cases.find((c) => c.id === 'wheat-scouting-f01')?.question).toContain('житен бегач');
    });
});

describe('the English questions', () => {
    it('are 20 reviewed questions in English, each with a reviewed reference answer', () => {
        expect(english.cases).toHaveLength(20);
        expect(retrievalDatasetProblems(english)).toEqual([]);
        expect(datasetReviewed(english)).toBe(true);
        expect(hasReferences(english)).toBe(true);
        expect(referencesReviewed(english)).toBe(true);
        for (const c of english.cases as GradedCase[]) {
            expect(c.language).toBe('en');
            expect(`${c.question}${c.referenceAnswer}`).not.toMatch(/[а-я]/i);
        }
    });
});

describe('the questions with no answer', () => {
    it('are 20 reviewed Bulgarian questions that name no source', () => {
        expect(unanswerable).toHaveLength(20);
        expect(new Set(unanswerable.map((c) => c.id)).size).toBe(20);
        for (const c of unanswerable) {
            expect(c.relevantRefs).toEqual([]);
            expect(c.reviewStatus).toBe('reviewed');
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
