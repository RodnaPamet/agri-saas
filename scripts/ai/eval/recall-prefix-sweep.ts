#!/usr/bin/env tsx
/**
 * Keyword prefix sweep for the retrieval-recall suites (roadmap A4).
 *
 * `TERM_PREFIX_LENGTH` (src/app-layer/ai/rag/keyword-terms.ts) was chosen on
 * the 44-question development set. This runs that set AND the 80-question
 * holdout at prefix lengths 4, 5, 6, 7 and none, in ONE process, through the
 * real `retrieve()` (the `keywordPrefixLength` measurement seam, which no
 * product caller passes), and prints one JSON line per (dataset, prefix):
 *
 *   { suite, dataset, reviewed, prefixLength, assessed, mode,
 *     keywordQuestions, failedQuestions, passagesEmbedded, reason,
 *     overall: { at1, at3, at5, questions }, bg: { … } }
 *
 * Figures only: no passage text, no question, no case id, and no error
 * message (a connection error can quote a host from the environment), so
 * `reason` is the not-assessed reason with every parenthesised detail cut.
 * Both sets are reviewed; `reviewed: false` marks a dataset holding a draft.
 *
 * Needs what the suite needs: DATABASE_URL, migrated, the GLOBAL corpus
 * ingested. For a keyword-only measurement, leave the embedding backend
 * unconfigured; the report's `mode` says which branch each run really used.
 *
 * The application's own structured logs also go to stdout (one JSON object
 * per line, no `suite` member), so keep the figures with a filter.
 *
 * Usage:
 *   DATABASE_URL=… tsx scripts/ai/eval/recall-prefix-sweep.ts | grep '"suite"'
 */
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
    DEFAULT_RETRIEVAL_DATASET,
    DEFAULT_RETRIEVAL_SUITE,
    HOLDOUT_RETRIEVAL_DATASET,
    HOLDOUT_RETRIEVAL_SUITE,
    runRetrievalRecall,
    type RetrievalRecallReport,
} from './retrieval-recall';
import { offlineCtx } from './offline-context';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASETS = join(HERE, 'datasets');

/** The prefix lengths measured; `null` is no cut. */
export const SWEEP_PREFIXES: ReadonlyArray<number | null> = [4, 5, 6, 7, null];

const SWEEP_DATASETS = [
    { file: DEFAULT_RETRIEVAL_DATASET, suiteName: DEFAULT_RETRIEVAL_SUITE },
    { file: HOLDOUT_RETRIEVAL_DATASET, suiteName: HOLDOUT_RETRIEVAL_SUITE },
] as const;

/** A report reduced to figures; nothing that can carry text or a value. */
export function sweepLine(report: RetrievalRecallReport): Record<string, unknown> {
    const figures = (f: RetrievalRecallReport['overall']) => ({
        at1: f.at1,
        at3: f.at3,
        at5: f.at5,
        questions: f.questions,
    });
    return {
        suite: report.suite,
        dataset: report.dataset,
        reviewed: report.reviewed,
        prefixLength: report.prefixLength,
        assessed: report.assessed,
        mode: report.mode,
        keywordQuestions: report.keywordQuestions,
        failedQuestions: report.failedQuestions,
        passagesEmbedded: report.passagesEmbedded,
        reason: report.assessed ? null : report.modeDetail.replace(/\s*\([^)]*\)/g, ''),
        overall: figures(report.overall),
        bg: figures(report.byPassageLanguage.bg),
    };
}

async function main(): Promise<void> {
    for (const prefixLength of SWEEP_PREFIXES) {
        for (const d of SWEEP_DATASETS) {
            const { report } = await runRetrievalRecall(offlineCtx(), DATASETS, { ...d, prefixLength });
            console.log(JSON.stringify(sweepLine(report)));
        }
    }
}

main()
    .then(() => process.exit(0))
    .catch((err) => {
        // The class only: a message can quote a value from the environment.
        console.error(`recall prefix sweep failed: ${err instanceof Error ? err.name : 'error'}`);
        process.exit(1);
    });
