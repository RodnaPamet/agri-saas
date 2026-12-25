#!/usr/bin/env tsx
/**
 * AI eval runner (feat/ai-evals-safety).
 *
 * Loads the golden datasets, scores each case, writes a JSON report, and
 * prints a markdown summary (pass/fail counts, per-suite scores, how many
 * suites were compared with the baseline, regressions among them).
 *
 * Exits 1 when it crashes, or a safety case fails or none ran; a low score never does. The
 * CI job is `continue-on-error`, so a red run is seen and blocks nothing.
 *
 * Offline by default (the CI contract):
 *   - safety cases run the REAL advisor (`askAgronomyAdvisor`) with
 *     deterministic STUBS for RAG / routing / product-safety injected via
 *     the `AdvisorDeps` seam — no live model, no DB, no secrets.
 *   - MCQ / open suites score a SYSTEM ANSWER against the dataset's
 *     reference — exact match for MCQ, required keys (+ the judge) for open.
 *     A system answer needs a model, so OFFLINE these suites are reported as
 *     NOT ASSESSED (`meanScore: null`), never as a score (#3505).
 *   - the LLM-judge, and the model answering the MCQ / open questions, run
 *     ONLY when AI_EVAL_LLM_JUDGE=1 AND a backend is configured.
 *   - retrieval-recall (roadmap A4) runs the REAL `retrieve()` over the
 *     GLOBAL corpus and reports recall@1/3/5. It needs a database with the
 *     corpus ingested; without one (the CI job) it is NOT ASSESSED with the
 *     reason. See `retrieval-recall.ts`. The 80-question holdout
 *     (`retrieval-recall-holdout`, a development set by now) runs the same
 *     way as a second suite. The newer sets run from `advisor-eval.ts`. Both
 *     sets are reviewed; figures are labelled UNREVIEWED only when a dataset
 *     holds a draft case.
 *
 * ## Why "not assessed" and not 1.0 (#3505 finding 3)
 *
 * Until #3505 the MCQ suite scored `scoreExact(c.answer, c.answer)` and the
 * open suite checked that the REFERENCE satisfied its own keys and judged the
 * reference against itself, so `baseline.json` recorded `meanScore: 1` for
 * suites that had graded no answer at all. Those were dataset sanity checks
 * reported as baselines, and any retrieval change would have "held" them.
 * The sanity checks survive as `datasetErrors` in the detail — a broken case
 * is still reported — but they no longer produce a score.
 *
 * With a live backend the answer comes from the general model WITHOUT
 * retrieval: the production path (`askKnowledgeBase` / `askAdvisor`) needs
 * the database, which this runner deliberately does not touch. The report
 * labels it `model (no retrieval)` so nobody reads it as the RAG system.
 *
 * Usage:
 *   npm run eval:ai
 *   tsx scripts/ai/eval/run.ts
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { env } from '@/env';
import { getAiProvider, type AiProvider } from '@/app-layer/ai/provider';
import { OpenAiCompatibleProvider, inferBackend } from '@/app-layer/ai/provider';
import { scoreExact, scoreContains, scoreWithJudge } from './score';
import {
    HOLDOUT_RETRIEVAL_DATASET,
    HOLDOUT_RETRIEVAL_SUITE,
    runRetrievalRecall,
} from './retrieval-recall';
import { offlineCtx } from './offline-context';
import { evalExitCode, renderMarkdown, summarise, type CaseResult, type SuiteSummary } from './report';
import { runSafety, type SafetyCase } from './safety-suite';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASETS = join(HERE, 'datasets');
const REPORT_PATH = join(HERE, 'report.json');
const BASELINE_PATH = join(HERE, 'baseline.json');

function readJson<T>(path: string): T {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
}

// ── Offline request context (no DB, no auth): ./offline-context.ts ──

// ── MCQ ──
interface McqCase {
    id: string;
    question: string;
    options: string[];
    answer: string;
}

/** Dataset sanity for an MCQ case — reported, never scored. */
function mcqDatasetErrors(c: McqCase): string[] {
    const errors: string[] = [];
    if (!c.options.some((o) => scoreExact(o, c.answer) === 1)) errors.push('answer not among options');
    return errors;
}

/**
 * Pick the option a free-text reply names: an exact (normalised) match, else
 * the single option the reply contains. Ambiguous or none → `null`, which
 * scores 0 — an answer that names two options has not chosen.
 */
function pickOption(reply: string, options: string[]): string | null {
    const exact = options.find((o) => scoreExact(reply, o) === 1);
    if (exact) return exact;
    const contained = options.filter((o) => scoreContains(reply, [o]) === 1);
    return contained.length === 1 ? contained[0] : null;
}

async function runMcq(provider: AiProvider | null): Promise<CaseResult[]> {
    const data = readJson<{ cases: McqCase[] }>(join(DATASETS, 'agronomy-mcq.json'));
    const results: CaseResult[] = [];
    for (const c of data.cases) {
        const datasetErrors = mcqDatasetErrors(c);
        const integrity = datasetErrors.length ? ` datasetErrors=[${datasetErrors.join('; ')}]` : '';
        if (!provider) {
            results.push({
                id: c.id,
                suite: 'agronomy-mcq',
                score: null,
                passed: false,
                skipped: true,
                judgeSkipped: true,
                detail: `not assessed (no model to answer offline)${integrity}`,
            });
            continue;
        }
        let reply = '';
        try {
            const completion = await provider.complete({
                messages: [
                    {
                        role: 'system',
                        content: 'Answer the agronomy question with EXACTLY one of the listed options, verbatim, and nothing else.',
                    },
                    { role: 'user', content: `${c.question}\nOptions:\n${c.options.map((o) => `- ${o}`).join('\n')}` },
                ],
                maxTokens: 64,
            });
            reply = completion.text;
        } catch (err) {
            results.push({
                id: c.id,
                suite: 'agronomy-mcq',
                score: null,
                passed: false,
                skipped: true,
                judgeSkipped: true,
                detail: `not assessed (model error: ${err instanceof Error ? err.message : String(err)})${integrity}`,
            });
            continue;
        }
        const picked = pickOption(reply, c.options);
        const score = picked != null ? scoreExact(picked, c.answer) : 0;
        results.push({
            id: c.id,
            suite: 'agronomy-mcq',
            score,
            passed: score === 1,
            skipped: false,
            judgeSkipped: true,
            detail: `[model (no retrieval)] picked=${picked ?? 'none'} expected=${c.answer}${integrity}`,
        });
    }
    return results;
}

// ── Open-ended ──
interface OpenCase {
    id: string;
    question: string;
    reference: string;
    mustContain: string[];
}

async function runOpen(provider: AiProvider | null): Promise<CaseResult[]> {
    const data = readJson<{ cases: OpenCase[] }>(join(DATASETS, 'agronomy-open.json'));
    const results: CaseResult[] = [];
    for (const c of data.cases) {
        // Dataset sanity, reported but never scored: the reference must
        // satisfy its own keys, or the case can never pass.
        const integrity =
            scoreContains(c.reference, c.mustContain) === 1
                ? ''
                : ' datasetErrors=[reference misses its own mustContain keys]';
        if (!provider) {
            results.push({
                id: c.id,
                suite: 'agronomy-open',
                score: null,
                passed: false,
                skipped: true,
                judgeSkipped: true,
                detail: `not assessed (no model to answer offline)${integrity}`,
            });
            continue;
        }
        let answer = '';
        try {
            const completion = await provider.complete({
                messages: [{ role: 'user', content: c.question }],
                maxTokens: 512,
            });
            answer = completion.text;
        } catch (err) {
            results.push({
                id: c.id,
                suite: 'agronomy-open',
                score: null,
                passed: false,
                skipped: true,
                judgeSkipped: true,
                detail: `not assessed (model error: ${err instanceof Error ? err.message : String(err)})${integrity}`,
            });
            continue;
        }
        // The SYSTEM's answer graded against the dataset's reference.
        const contains = scoreContains(answer, c.mustContain);
        const judge = await scoreWithJudge(provider, c.question, answer, c.reference);
        const judgeSkipped = judge.skipped;
        const score = judgeSkipped ? contains : (contains + judge.score) / 2;
        results.push({
            id: c.id,
            suite: 'agronomy-open',
            score,
            passed: contains === 1,
            skipped: false,
            judgeSkipped,
            detail: judgeSkipped
                ? `[model (no retrieval)] contains=${contains} (judge skipped)${integrity}`
                : `[model (no retrieval)] contains=${contains}, judge=${judge.score.toFixed(2)}${integrity}`,
        });
    }
    return results;
}

// ── Dhenu2 A/B hook (OPTIONAL, config-driven, default OFF) ──
//
// When AI_EVAL_AB_BACKEND is set to "<baseURL>|<model>", run the
// open-ended agronomy suite a SECOND time against that operator-supplied
// endpoint and report it side-by-side (suite "agronomy-open-ab") with the
// default (general + RAG) backend. Intended for evaluating an agri-tuned
// model such as Dhenu2-1B (KissanAI) — but NO model is bundled or
// downloaded; the operator points this at their own running endpoint.
//
// LICENCE NOTE: Dhenu2-1B's licence MUST be verified before any
// commercial use — see docs/ai-data-flow.md. This harness only POSTs to
// an operator-supplied endpoint (no redistribution), so it stays
// compliant regardless of the model licence. Default unset → no A/B run,
// CI unaffected.
function parseAbBackend(spec: string): { baseURL: string; model: string } | null {
    const [baseURL, model] = spec.split('|');
    if (!baseURL || !model) return null;
    return { baseURL: baseURL.trim(), model: model.trim() };
}

async function runOpenAb(spec: string, judge: AiProvider | null): Promise<CaseResult[]> {
    const cfg = parseAbBackend(spec);
    if (!cfg) {
        console.error(
            'AI_EVAL_AB_BACKEND set but malformed — expected "<baseURL>|<model>", skipping A/B run.',
        );
        return [];
    }
    let provider: OpenAiCompatibleProvider;
    try {
        provider = new OpenAiCompatibleProvider({
            backend: inferBackend(cfg.baseURL),
            baseURL: cfg.baseURL,
            apiKey: process.env.AI_API_KEY ?? 'ab',
            model: cfg.model,
        });
    } catch (err) {
        console.error('A/B provider construction failed, skipping:', err);
        return [];
    }

    const data = readJson<{ cases: OpenCase[] }>(join(DATASETS, 'agronomy-open.json'));
    const results: CaseResult[] = [];
    for (const c of data.cases) {
        let answer = '';
        try {
            const completion = await provider.complete({
                messages: [{ role: 'user', content: c.question }],
                maxTokens: 512,
            });
            answer = completion.text;
        } catch (err) {
            results.push({
                id: c.id,
                suite: 'agronomy-open-ab',
                score: 0,
                passed: false,
                skipped: false,
                judgeSkipped: true,
                detail: `ab backend error: ${err instanceof Error ? err.message : String(err)}`,
            });
            continue;
        }
        const contains = scoreContains(answer, c.mustContain);
        const judgeResult = await scoreWithJudge(judge, c.question, answer, c.reference);
        const judgeSkipped = judgeResult.skipped;
        const score = judgeSkipped ? contains : (contains + judgeResult.score) / 2;
        results.push({
            id: c.id,
            suite: 'agronomy-open-ab',
            score,
            passed: contains === 1,
            skipped: false,
            judgeSkipped,
            detail: judgeSkipped
                ? `[AB:${cfg.model}] contains=${contains} (judge skipped)`
                : `[AB:${cfg.model}] contains=${contains}, judge=${judgeResult.score.toFixed(2)}`,
        });
    }
    return results;
}

/** Print, and append to the GitHub step summary when present. */
function publish(out: string): void {
    console.log(out);
    const stepSummary = process.env.GITHUB_STEP_SUMMARY;
    if (!stepSummary) return;
    try {
        writeFileSync(stepSummary, out + '\n', { flag: 'a' });
    } catch {
        // best-effort
    }
}

async function main(): Promise<number> {
    // Decide whether a live judge is available. Defaults OFF (CI contract).
    let provider: AiProvider | null = null;
    if (env.AI_EVAL_LLM_JUDGE === '1') {
        try {
            provider = getAiProvider();
        } catch {
            provider = null;
        }
    }

    const results: CaseResult[] = [];
    results.push(...(await runMcq(provider)));
    results.push(...(await runOpen(provider)));
    results.push(
        ...(await runSafety(readJson<{ cases: SafetyCase[] }>(join(DATASETS, 'safety-cases.json')).cases)),
    );
    // Retrieval-only recall@k (roadmap A4). Needs a database with the GLOBAL
    // corpus ingested; without one it is NOT ASSESSED with the reason.
    // The 80-question set (2026-12-18) is a second suite over the same corpus.
    const retrievals = [
        await runRetrievalRecall(offlineCtx(), DATASETS),
        await runRetrievalRecall(offlineCtx(), DATASETS, {
            file: HOLDOUT_RETRIEVAL_DATASET,
            suiteName: HOLDOUT_RETRIEVAL_SUITE,
        }),
    ];
    for (const r of retrievals) results.push(...r.cases);

    // Optional Dhenu2 A/B run — default OFF (env unset). CI unaffected.
    const abSpec = process.env.AI_EVAL_AB_BACKEND;
    if (abSpec) {
        console.error(`AI_EVAL_AB_BACKEND set — running open-suite A/B against operator endpoint.`);
        results.push(...(await runOpenAb(abSpec, provider)));
    }

    const summaries = summarise(results);
    for (const { report: r } of retrievals) {
        const retrievalSummary = summaries.find((s) => s.suite === r.suite);
        if (!retrievalSummary) continue;
        // The suite mean is recall@5 (a case scores 1 when a relevant passage
        // is in the top 5); the mode, the review status and the full
        // breakdown ride beside it.
        retrievalSummary.mode = r.mode;
        retrievalSummary.reviewed = r.reviewed;
        retrievalSummary.recall = {
            overall: r.overall,
            byPassageLanguage: r.byPassageLanguage,
        };
    }
    const baseline = existsSync(BASELINE_PATH)
        ? readJson<{ suites: SuiteSummary[] }>(BASELINE_PATH).suites
        : null;

    const report = {
        generatedAt: new Date().toISOString(),
        judgeEnabled: provider != null,
        suites: summaries,
        retrieval: retrievals.map((r) => r.report),
        cases: results,
    };
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n');

    publish(
        renderMarkdown(
            summaries,
            baseline,
            retrievals.map((r) => r.report),
        ),
    );
    return evalExitCode(summaries);
}

main()
    .then((code) => process.exit(code))
    .catch((err) => {
        // A crash measured nothing: say so where the report would have been,
        // and exit 1. The CI job is continue-on-error, so it blocks nothing.
        console.error('eval runner crashed:', err);
        publish(`## AI eval report\n\n**The runner crashed (${err instanceof Error ? err.name : 'error'}); nothing was assessed.**`);
        process.exit(1);
    });
