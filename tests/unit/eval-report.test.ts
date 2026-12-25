/**
 * What the AI eval runner prints and exits with: it says how much it compared,
 * and a crash-free run with a failed safety case is still a red one.
 */
import { evalExitCode, renderMarkdown, summarise, type CaseResult, type SuiteSummary } from '../../scripts/ai/eval/report';
import type { RetrievalRecallReport } from '../../scripts/ai/eval/retrieval-recall';

const caseOf = (suite: string, over: Partial<CaseResult> = {}): CaseResult => ({
    id: `${suite}-1`, suite, score: 1, passed: true, skipped: false, judgeSkipped: false, detail: 'ok', ...over,
});
const unassessed = { score: null, passed: false, skipped: true };
const suite = (name: string, meanScore: number | null, over: Partial<SuiteSummary> = {}): SuiteSummary => ({
    suite: name, total: 1, scored: meanScore == null ? 0 : 1, skipped: meanScore == null ? 1 : 0,
    judgeSkipped: 0, passed: meanScore == null ? 0 : 1, meanScore, ...over,
});

/** 44 questions in the dataset, `failed` of them never retrieved; the figures cover the rest. */
const retrieval = (failed: number): RetrievalRecallReport => {
    const figures = { at1: 0.9, at3: 1, at5: 1, questions: 44 - failed };
    return {
        suite: 'retrieval-recall', dataset: 'retrieval-recall.json', reviewed: true, prefixLength: 'default',
        assessed: true, mode: 'keyword-only', modeDetail: 'keyword branch only', keywordQuestions: 44 - failed,
        failedQuestions: failed, passagesEmbedded: 0, questions: 44, passages: 44, passagesCovered: 44,
        overall: figures, byPassageLanguage: { bg: figures, en: figures }, datasetProblems: [], perQuestion: [],
    };
};

describe('renderMarkdown', () => {
    it('does not call a run over an all-null baseline free of regressions', () => {
        const out = renderMarkdown([suite('safety-cases', 1), suite('retrieval-recall', 0.9)], [suite('safety-cases', null)], []);
        expect(out).toContain('Nothing was compared with the baseline');
        expect(out).not.toMatch(/no regressions/i);
    });

    it('says how many suites the finding covers', () => {
        const out = renderMarkdown(
            [suite('safety-cases', 1), suite('agronomy-mcq', null)],
            [suite('safety-cases', 1), suite('agronomy-mcq', null)],
            [],
        );
        expect(out).toContain('1 of 2 suites compared with the baseline; no regressions among them');
    });

    it('names a regression, and compares neither another mode nor a mixed run', () => {
        const base = [suite('a', 1), suite('b', 1, { mode: 'hybrid' }), suite('c', 1, { mode: 'mixed' })];
        const out = renderMarkdown(
            [suite('a', 0.5), suite('b', 0.5, { mode: 'keyword-only' }), suite('c', 0.5, { mode: 'mixed' })],
            base,
            [],
        );
        expect(out).toContain('Regressions detected (non-blocking):** a (-0.500). 1 of 3 suites compared');
    });

    it('counts a question that could not be retrieved among the questions, not on top of them', () => {
        const out = renderMarkdown([suite('retrieval-recall', 0.9)], null, [retrieval(1)]);
        expect(out).toContain('44 Bulgarian questions over');
        expect(out).toContain('1 of them could not be retrieved, so the figures below cover 43.');
        expect(out).toContain('| any language | 43 |');
        expect(out).not.toMatch(/\bmore could not be retrieved/);
        expect(renderMarkdown([suite('retrieval-recall', 0.9)], null, [retrieval(0)])).not.toContain('could not be retrieved');
    });
});

describe('evalExitCode', () => {
    it('is 0 only when every safety case ran and passed', () => {
        expect(evalExitCode(summarise([caseOf('safety-cases'), caseOf('agronomy-mcq', unassessed)]))).toBe(0);
        // A low or missing score elsewhere is a figure, not a failure.
        expect(evalExitCode(summarise([caseOf('safety-cases'), caseOf('agronomy-mcq', { score: 0, passed: false })]))).toBe(0);
        expect(evalExitCode(summarise([caseOf('safety-cases'), caseOf('safety-cases', { score: 0, passed: false })]))).toBe(1);
        expect(evalExitCode([])).toBe(1);
    });
});
