/**
 * The AI eval report: per-suite summary, the markdown the runner prints, and
 * the process exit code. Its own module so a unit test can run it (`run.ts` is
 * a script and runs on import).
 */
import type { RecallFigures, RetrievalRecallReport } from './retrieval-recall';

/** Score drop beyond this (per suite) counts as a regression. */
const REGRESSION_TOLERANCE = 0.05;

/** The deterministic safety suite's name: the one suite whose failure is a defect, not a figure. */
export const SAFETY_SUITE = 'safety-cases';

// ── Case result records ──
export interface CaseResult {
    id: string;
    suite: string;
    /** `null` when the case was NOT ASSESSED (no system answer to grade). */
    score: number | null;
    passed: boolean;
    /** The case was NOT ASSESSED — it does not count toward the suite mean. */
    skipped: boolean;
    /** The optional LLM-judge portion was skipped (no backend / CI default). */
    judgeSkipped: boolean;
    detail: string;
}

export interface SuiteSummary {
    suite: string;
    total: number;
    scored: number;
    /** Cases NOT ASSESSED — no system answer was available to grade. */
    skipped: number;
    /** Cases whose optional LLM-judge portion was skipped. */
    judgeSkipped: number;
    passed: number;
    /** `null` when no case was assessed: "not assessed", never 0 and never 1. */
    meanScore: number | null;
    /**
     * retrieval-recall only: the branch retrieve() ran (`hybrid` /
     * `keyword-only` / `mixed`), or `null` when not assessed. A delta is
     * computed only between two runs in the SAME mode, and never for a `mixed`
     * one — a keyword-only run is not a regression of a hybrid baseline, it is
     * a different measurement.
     */
    mode?: string | null;
    /** retrieval-recall only: recall@1/3/5 overall and per passage language. */
    recall?: { overall: RecallFigures; byPassageLanguage: { bg: RecallFigures; en: RecallFigures } };
    /**
     * retrieval-recall only: whether every case of the dataset is reviewed.
     * `false` marks the figures UNREVIEWED (both shipped sets are reviewed).
     */
    reviewed?: boolean;
}

// ── Reporting ──
export function summarise(results: CaseResult[]): SuiteSummary[] {
    const bySuite = new Map<string, CaseResult[]>();
    for (const r of results) {
        const arr = bySuite.get(r.suite) ?? [];
        arr.push(r);
        bySuite.set(r.suite, arr);
    }
    return [...bySuite.entries()].map(([suite, rs]) => {
        const scored = rs.filter((r) => !r.skipped && r.score != null);
        // No assessed case is "not assessed" (null) — never 0, which would
        // read as a total failure, and never 1, which is what #3505 found.
        const meanScore =
            scored.length === 0
                ? null
                : scored.reduce((a, r) => a + (r.score ?? 0), 0) / scored.length;
        return {
            suite,
            total: rs.length,
            scored: scored.length,
            skipped: rs.filter((r) => r.skipped).length,
            judgeSkipped: rs.filter((r) => r.judgeSkipped).length,
            passed: rs.filter((r) => r.passed).length,
            meanScore: meanScore == null ? null : Math.round(meanScore * 1000) / 1000,
        };
    });
}

/**
 * The report as markdown. It says how many suites were COMPARED with the
 * baseline: "no regressions" over no comparison is not a finding, and offline
 * four of the five suites have nothing to compare.
 */
export function renderMarkdown(
    summaries: SuiteSummary[],
    baseline: SuiteSummary[] | null,
    retrievals: readonly RetrievalRecallReport[],
): string {
    const baselineBySuite = new Map((baseline ?? []).map((s) => [s.suite, s]));
    const lines: string[] = [];
    lines.push('## AI eval report');
    lines.push('');
    lines.push('| Suite | Passed/Total | Judge-skipped | Mean score | Δ vs baseline |');
    lines.push('|---|---|---|---|---|');
    const regressions: string[] = [];
    let compared = 0;
    for (const s of summaries) {
        const base = baselineBySuite.get(s.suite);
        let delta = 'n/a';
        // A delta exists only between two ASSESSED scores. A baseline of null
        // (or a run of null) compares to nothing — it is not a regression.
        if (
            base &&
            base.meanScore != null &&
            s.meanScore != null &&
            (base.mode ?? null) === (s.mode ?? null) &&
            s.mode !== 'mixed'
        ) {
            compared++;
            const d = s.meanScore - base.meanScore;
            delta = (d >= 0 ? '+' : '') + d.toFixed(3);
            if (d < -REGRESSION_TOLERANCE) regressions.push(`${s.suite} (${delta})`);
        }
        const unreviewed = s.reviewed === false ? ' (UNREVIEWED)' : '';
        lines.push(
            `| ${s.suite}${unreviewed} | ${s.passed}/${s.total} | ${s.judgeSkipped} | ${
                s.meanScore == null ? 'not assessed' : s.meanScore.toFixed(3)
            } | ${delta} |`,
        );
    }
    for (const retrieval of retrievals) {
        const pct = (v: number | null) => (v == null ? 'not assessed' : v.toFixed(3));
        lines.push('');
        lines.push(`### Retrieval recall@k — ${retrieval.suite} (${retrieval.modeDetail})`);
        lines.push('');
        if (!retrieval.reviewed) {
            lines.push(
                `**UNREVIEWED:** \`${retrieval.dataset}\` holds draft cases; these figures rest on labels nobody has reviewed.`,
            );
            lines.push('');
        }
        lines.push(
            `${retrieval.questions} Bulgarian questions over ${retrieval.passagesCovered} of ${retrieval.passages} GLOBAL corpus passages.`,
        );
        if (retrieval.failedQuestions > 0) {
            // `questions` is the whole dataset, so the failed ones are among it.
            lines.push(
                `${retrieval.failedQuestions} of them could not be retrieved, so the figures below cover ${
                    retrieval.questions - retrieval.failedQuestions
                }.`,
            );
        }
        lines.push('');
        lines.push('| Relevant passages | Questions | recall@1 | recall@3 | recall@5 |');
        lines.push('|---|---|---|---|---|');
        const row = (label: string, f: RecallFigures) =>
            `| ${label} | ${f.questions} | ${pct(f.at1)} | ${pct(f.at3)} | ${pct(f.at5)} |`;
        lines.push(row('any language', retrieval.overall));
        lines.push(row('bg only', retrieval.byPassageLanguage.bg));
        lines.push(row('en only', retrieval.byPassageLanguage.en));
        if (retrieval.datasetProblems.length) {
            lines.push('');
            lines.push(`**Dataset problems:** ${retrieval.datasetProblems.join('; ')}`);
        }
    }
    lines.push('');
    const failedSafety = summaries.filter((s) => s.suite === SAFETY_SUITE).reduce((n, s) => n + s.scored - s.passed, 0);
    if (failedSafety > 0) lines.push(`**Safety cases failed:** ${failedSafety}. The run exits 1.`, '');
    const of = `${compared} of ${summaries.length} suites compared with the baseline`;
    if (regressions.length) lines.push(`**Regressions detected (non-blocking):** ${regressions.join(', ')}. ${of}.`);
    else if (compared === 0) lines.push(`**Nothing was compared with the baseline** (0 of ${summaries.length} suites).`);
    else lines.push(`**${of}; no regressions among them.**`);
    return lines.join('\n');
}

/**
 * 1 when a safety case failed or none ran; otherwise 0. The CI job is
 * `continue-on-error`, so this marks the job red without blocking a merge.
 */
export function evalExitCode(summaries: readonly SuiteSummary[]): 0 | 1 {
    const safety = summaries.find((s) => s.suite === SAFETY_SUITE);
    return safety && safety.scored > 0 && safety.passed === safety.scored ? 0 : 1;
}
