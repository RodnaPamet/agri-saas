#!/usr/bin/env tsx
/**
 * Answer grading CLI (roadmap A4). Grades both retrieval datasets' answers at
 * the given keyword prefixes and prints one JSON line of figures per
 * (dataset, prefix). Figures only — see answer-grading.ts.
 *
 * The judge is `getAiProvider()`, so it is whatever AI_BACKEND / AI_MODEL name
 * in this process (for a Claude judge: AI_BACKEND=claude and an
 * ANTHROPIC_API_KEY). The answers go through the product's own routed path.
 *
 * Usage:
 *   DATABASE_URL=… AI_BACKEND=claude AI_MODEL=… tsx scripts/ai/eval/answer-grading-run.ts [prefix…]
 * Prefixes are integers or `none`; default is the shipped prefix only.
 */
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { getAiProvider, type AiProvider } from '@/app-layer/ai/provider';
import { DEFAULT_RETRIEVAL_DATASET, HOLDOUT_RETRIEVAL_DATASET } from './retrieval-recall';
import { parsePrefixes, runAnswerGrading } from './answer-grading';
import { offlineCtx } from './offline-context';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASETS = join(HERE, 'datasets');

async function main(): Promise<void> {
    const prefixes = parsePrefixes(process.argv.slice(2));
    let judge: AiProvider | null = null;
    try {
        judge = getAiProvider();
    } catch {
        judge = null;
    }
    for (const prefixLength of prefixes) {
        for (const file of [DEFAULT_RETRIEVAL_DATASET, HOLDOUT_RETRIEVAL_DATASET]) {
            const r = await runAnswerGrading(offlineCtx(), DATASETS, {
                file,
                judge,
                ...(prefixLength === undefined ? {} : { prefixLength }),
            });
            console.log(JSON.stringify({ grading: true, ...r }));
        }
    }
}

main()
    .then(() => process.exit(0))
    .catch((err) => {
        // The class only: a message can quote a value from the environment.
        console.error(`answer grading failed: ${err instanceof Error ? err.name : 'error'}`);
        process.exit(1);
    });
