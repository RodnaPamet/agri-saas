/**
 * Retrieval-only recall@k over the GLOBAL corpus (roadmap A4).
 *
 * Every other suite in this runner grades an ANSWER. This one grades the step
 * before it: given a farmer's question, does `retrieve()` — the real hybrid
 * vector + keyword search the advisor uses — put a passage that answers it in
 * its top k? The questions and their labels are
 * `datasets/retrieval-recall.json`: Bulgarian questions, each labelled with
 * every `sourceRef` in `scripts/rag/corpus.ts`'s `GLOBAL_CORPUS` that answers
 * it.
 *
 * ## It needs a database, and says so when it has none
 *
 * `retrieve()` reads `KnowledgeChunk` rows through `runInTenantContext`, so
 * the suite needs a reachable database with the GLOBAL corpus ingested
 * (`npm run rag:ingest`). Whatever is missing — no `DATABASE_URL`, an
 * unreachable server, an unmigrated schema, a corpus not (fully) ingested, a
 * stored passage whose text is not this corpus's — is reported as NOT ASSESSED
 * with that reason, and the suite's mean is `null`. It never reports a number
 * it did not measure. The CI job `AI evals (non-blocking)` has no database, so
 * there it is not assessed; the `test` job has one, and
 * `tests/integration/retrieval-recall-corpus.test.ts` holds the keyword-only
 * figures to a floor there.
 *
 * ## The mode is part of the figure, and it is observed
 *
 * `retrieve()` degrades to its keyword branch alone when the embedding
 * provider fails, and it does so silently (a log line), one question at a
 * time. So `retrieve()` itself says which branch each question ran
 * (`onBranch`), and the report counts them:
 *
 *   - every question had a query vector, and every passage has one → `hybrid`;
 *   - some questions fell back → `mixed`, with the number. A mixed run is
 *     compared with no baseline;
 *   - none had one, or no stored passage has a vector to find → `keyword-only`,
 *     with the reason;
 *   - questions searched by vector while only SOME passages have one → NOT
 *     ASSESSED: the figure would describe a half-embedded corpus.
 *
 * Until 2026-12-24 the mode came from one probe before the run, which missed a
 * fallback, a cached query vector and a half-embedded corpus.
 *
 * The keyword branch matches a chunk holding ANY of the question's content
 * words and ranks by how many it holds (`src/app-layer/ai/rag/keyword-terms.ts`,
 * 2026-12-18). Until then it was `text ILIKE '%<whole question>%'`, which a
 * natural question never is, and keyword-only recall was 0.000. Either way a
 * keyword-only figure is a statement about that branch, reported as such,
 * labelled, and never compared with a hybrid baseline.
 *
 * There is no offline embedding fixture: the repository has no deterministic
 * embedder, and a made-up one would measure itself rather than the production
 * model. The vector branch is assessed only against a real embedding backend.
 *
 * ## The datasets, and a review status on each figure
 *
 * `retrieval-recall.json` is the development set: the keyword branch's prefix
 * length was chosen on it, so a figure from it says how well that choice fits
 * the questions it was tuned on. `retrieval-recall-holdout.json` (80 questions,
 * 2026-12-18) was written afterwards to check that choice, and has since been
 * used to choose the prefix and the vector branch, so it is a SECOND
 * DEVELOPMENT SET now (the file keeps its name for the records that cite it).
 * The runner runs each as its own suite. Both are reviewed by the owner
 * (2026-12-18). `retrieval-fresh-holdout.json` (44 questions, 2026-12-24) was the
 * holdout and is used: it was run on 25 December 2026, for the crop filter.
 * `retrieval-unseen-holdout.json` (44 questions, 2026-12-31) is the holdout now.
 * No search has been run over it, and the first decision made on it uses it up:
 * `advisor-eval.ts` runs it once, never the runner.
 * `retrieval-english.json` holds the English questions. A dataset holding any
 * draft case reports `reviewed: false`, and its figures are labelled
 * UNREVIEWED.
 *
 * `prefixLength`, `languageBonus` and `applicability` are MEASUREMENT seams,
 * handed to `retrieve()` options no product caller passes. Omitted, retrieval
 * runs exactly as production does.
 */
import { hash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { getEmbeddingProvider } from '@/app-layer/ai/provider';
import { keywordOnlyFlagOn, retrieve, type RetrievalBranch } from '@/app-layer/ai/rag/retrieve';
import type { RequestContext } from '@/app-layer/types';
import { GLOBAL_CORPUS, type CorpusEntry } from '../../rag/corpus';
import { recallAtK, restrictRelevant, type RankedRetrieval } from './score';

/** The cut-offs reported. retrieve() is asked for the largest. */
export const RECALL_KS = [1, 3, 5] as const;
const TOP_K = Math.max(...RECALL_KS);
const PROBE_TIMEOUT_MS = 10_000;

/** The development set's file, and the suite name its cases report under. */
export const DEFAULT_RETRIEVAL_DATASET = 'retrieval-recall.json';
export const DEFAULT_RETRIEVAL_SUITE = 'retrieval-recall';
/** The first holdout (2026-12-18, reviewed). Used for two decisions since, so a development set now. */
export const HOLDOUT_RETRIEVAL_DATASET = 'retrieval-recall-holdout.json';
export const HOLDOUT_RETRIEVAL_SUITE = 'retrieval-recall-holdout';
/** The second holdout (2026-12-24, reviewed 2026-12-31). Used on 25 December 2026, for the crop filter. */
export const FRESH_HOLDOUT_DATASET = 'retrieval-fresh-holdout.json';
/** The holdout (2026-12-31, draft): no search has been run over it. One decision, then a new one is needed. */
export const UNSEEN_HOLDOUT_DATASET = 'retrieval-unseen-holdout.json';
/** English questions with reference answers (2026-12-24, reviewed 2026-12-31). */
export const ENGLISH_DATASET = 'retrieval-english.json';

export interface RetrievalCase {
    id: string;
    question: string;
    /** Language of the question; passed to retrieve() as its preference. */
    language: 'bg' | 'en';
    /** Every GLOBAL_CORPUS sourceRef that answers the question. */
    relevantRefs: string[];
    note?: string;
    labelledBy: string;
    reviewStatus: string;
}

export interface RetrievalDataset {
    version: number;
    description?: string;
    labelledBy?: string;
    /** Free text describing the dataset's review as a whole. */
    reviewStatus?: string;
    /** False when the set does not try to ask about every passage. */
    coversCorpus?: false;
    cases: RetrievalCase[];
}

export interface RetrievalRecallOptions {
    /** Dataset file under `datasetsDir`. Default {@link DEFAULT_RETRIEVAL_DATASET}. */
    file?: string;
    /** Suite name on every case result. Default {@link DEFAULT_RETRIEVAL_SUITE}. */
    suiteName?: string;
    /**
     * MEASUREMENT ONLY: the keyword prefix length handed to `retrieve()`
     * (`keywordPrefixLength`). Omitted, retrieval runs as production does.
     */
    prefixLength?: number | null;
    /** MEASUREMENT ONLY: the language bonus handed to `retrieve()`. */
    languageBonus?: number;
    /** MEASUREMENT ONLY: the weight of the keyword branch handed to `retrieve()`. */
    keywordWeight?: number;
    /** MEASUREMENT ONLY: `false` searches without the crop, stage and region filter. */
    applicability?: false;
    /**
     * Which language each search prefers. `question` (the default) is the
     * question's own. `route` passes none, as the product's route does, so
     * Bulgarian is preferred whatever language the question is in.
     */
    preference?: 'question' | 'route';
}

/** One question's outcome, to compare two runs question by question. */
export interface QuestionOutcome {
    id: string;
    branch: RetrievalBranch;
    /** Where the first passage that answers it came, from 1; null when none did in the top 5. */
    rank: number | null;
}

export interface RecallFigures {
    at1: number | null;
    at3: number | null;
    at5: number | null;
    /** Questions in this split's population. */
    questions: number;
}

export type RetrievalMode = 'hybrid' | 'keyword-only' | 'mixed';

export interface RetrievalRecallReport {
    /** The suite name its cases report under. */
    suite: string;
    /** The dataset file measured. */
    dataset: string;
    /**
     * Whether EVERY case of the dataset is reviewed. False for a draft
     * dataset (or any draft case): its figures are unreviewed and labelled so.
     */
    reviewed: boolean;
    /** The keyword prefix length measured, or `'default'` (production's). */
    prefixLength: number | null | 'default';
    assessed: boolean;
    mode: RetrievalMode | null;
    /** Why this mode (or why not assessed), in words. */
    modeDetail: string;
    /** Questions answered from the keyword branch alone; `null` when not assessed. */
    keywordQuestions: number | null;
    /** Questions `retrieve()` failed on, left out of the figures. */
    failedQuestions: number;
    /** Stored passages that carry a vector; `null` when the corpus was not read. */
    passagesEmbedded: number | null;
    questions: number;
    passages: number;
    passagesCovered: number;
    overall: RecallFigures;
    /** Split by the language of the relevant passage (questions are Bulgarian). */
    byPassageLanguage: { bg: RecallFigures; en: RecallFigures };
    datasetProblems: string[];
    /** Every measured question; empty when not assessed. */
    perQuestion: QuestionOutcome[];
}

/** One case's outcome, in the runner's CaseResult shape. */
export interface RetrievalCaseResult {
    id: string;
    suite: string;
    score: number | null;
    passed: boolean;
    skipped: boolean;
    judgeSkipped: boolean;
    detail: string;
}

export function loadRetrievalDataset(datasetsDir: string, file: string = DEFAULT_RETRIEVAL_DATASET): RetrievalDataset {
    return JSON.parse(readFileSync(join(datasetsDir, file), 'utf8')) as RetrievalDataset;
}

/**
 * True only when the dataset has cases and every one is reviewed (its
 * `reviewStatus` starts with "reviewed"). A draft case — or an empty
 * dataset, which reviews nothing — makes the whole dataset's figures
 * unreviewed.
 */
export function datasetReviewed(dataset: RetrievalDataset): boolean {
    return (
        dataset.cases.length > 0 &&
        dataset.cases.every((c) => typeof c.reviewStatus === 'string' && /^reviewed\b/i.test(c.reviewStatus.trim()))
    );
}

/**
 * Labels that cannot be right: a ref the corpus does not hold, a case with no
 * ref, a passage no question covers (unless the set says it does not cover the
 * corpus). Pure — the unit test holds it empty.
 */
export function retrievalDatasetProblems(
    dataset: RetrievalDataset,
    corpus: readonly CorpusEntry[] = GLOBAL_CORPUS,
): string[] {
    const problems: string[] = [];
    const known = new Set(corpus.map((e) => e.sourceRef));
    const covered = new Set<string>();
    const ids = new Set<string>();
    for (const c of dataset.cases) {
        if (ids.has(c.id)) problems.push(`${c.id}: duplicate case id`);
        ids.add(c.id);
        if (c.relevantRefs.length === 0) problems.push(`${c.id}: no relevant ref`);
        for (const ref of c.relevantRefs) {
            if (!known.has(ref)) problems.push(`${c.id}: unknown sourceRef ${ref}`);
            covered.add(ref);
        }
    }
    for (const e of dataset.coversCorpus === false ? [] : corpus) {
        if (!covered.has(e.sourceRef)) problems.push(`passage ${e.sourceRef}: no question`);
    }
    return problems;
}

function figures(cases: readonly RankedRetrieval[]): RecallFigures {
    const round = (v: number | null) => (v == null ? null : Math.round(v * 1000) / 1000);
    return {
        at1: round(recallAtK(cases, 1)),
        at3: round(recallAtK(cases, 3)),
        at5: round(recallAtK(cases, 5)),
        questions: cases.filter((c) => c.relevant.length > 0).length,
    };
}

/** Recall overall and per passage language, from labelled rankings. */
export function recallReport(
    cases: readonly RankedRetrieval[],
    languageOf: (ref: string) => string | undefined,
): Pick<RetrievalRecallReport, 'overall' | 'byPassageLanguage'> {
    return {
        overall: figures(cases),
        byPassageLanguage: {
            bg: figures(restrictRelevant(cases, (ref) => languageOf(ref) === 'bg')),
            en: figures(restrictRelevant(cases, (ref) => languageOf(ref) === 'en')),
        },
    };
}

const EMPTY: RecallFigures = { at1: null, at3: null, at5: null, questions: 0 };

interface SuiteIdentity {
    suite: string;
    dataset: string;
    reviewed: boolean;
    prefixLength: number | null | 'default';
}

function notAssessed(
    id: SuiteIdentity,
    dataset: RetrievalDataset,
    reason: string,
    problems: string[],
    passagesEmbedded: number | null = null,
): { report: RetrievalRecallReport; cases: RetrievalCaseResult[] } {
    return {
        report: {
            ...id,
            assessed: false,
            mode: null,
            modeDetail: `not assessed: ${reason}`,
            keywordQuestions: null,
            failedQuestions: 0,
            passagesEmbedded,
            questions: dataset.cases.length,
            passages: GLOBAL_CORPUS.length,
            passagesCovered: new Set(dataset.cases.flatMap((c) => c.relevantRefs)).size,
            overall: EMPTY,
            byPassageLanguage: { bg: EMPTY, en: EMPTY },
            datasetProblems: problems,
            perQuestion: [],
        },
        cases: dataset.cases.map((c) => ({
            id: c.id,
            suite: id.suite,
            score: null,
            passed: false,
            skipped: true,
            judgeSkipped: true,
            detail: `not assessed (${reason})`,
        })),
    };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export interface StoredChunk {
    id: string;
    sourceRef: string;
    embedded: boolean;
    /** md5 of the stored text, to compare with this build's corpus. */
    textMd5: string;
}

/** Read the labelled passages' GLOBAL chunks, or say why they cannot be read. */
export async function readStoredChunks(
    url: string,
    refs: string[],
): Promise<{ chunks: StoredChunk[] } | { reason: string }> {
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
    try {
        await client.connect();
    } catch (err) {
        return { reason: `database unreachable (${message(err)})` };
    }
    try {
        const res = await client.query<StoredChunk>(
            `SELECT "id", "sourceRef", ("embedding" IS NOT NULL) AS "embedded", md5("text") AS "textMd5"
               FROM "KnowledgeChunk"
              WHERE "tenantId" IS NULL AND "sourceRef" = ANY($1::text[])`,
            [refs],
        );
        return { chunks: res.rows };
    } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === '42P01') return { reason: 'schema not migrated (no KnowledgeChunk table)' };
        return { reason: `corpus read failed (${message(err)})` };
    } finally {
        await client.end().catch(() => undefined);
    }
}

/**
 * Why the stored corpus cannot be measured, or `null` when it is this build's.
 * A passage edited in `corpus.ts` keeps its old stored text until the seed runs
 * again, and grading old text against labels reviewed for the new one says
 * nothing about either.
 */
export function storedCorpusProblem(
    chunks: readonly StoredChunk[],
    corpus: readonly CorpusEntry[] = GLOBAL_CORPUS,
): string | null {
    const present = new Set(chunks.map((c) => c.sourceRef));
    const missing = corpus.filter((e) => !present.has(e.sourceRef)).length;
    if (missing > 0) {
        return `GLOBAL corpus not ingested: ${corpus.length - missing} of ${corpus.length} passages present (run npm run rag:ingest)`;
    }
    const expected = new Map(corpus.map((e) => [e.sourceRef, hash('md5', e.text)]));
    const differing = new Set(chunks.filter((c) => expected.get(c.sourceRef) !== c.textMd5).map((c) => c.sourceRef));
    if (differing.size > 0) {
        return `${differing.size} of ${corpus.length} stored passages differ from this build's corpus (run npm run rag:ingest)`;
    }
    return null;
}

/**
 * The mode a run was in, from the branch each measured question ran. With no
 * stored passage embedded the vector branch reads nothing, so every hit is a
 * keyword hit whatever the question had.
 */
export function observedMode(branches: readonly RetrievalBranch[], embedded: number): RetrievalMode | null {
    const keyword = branches.filter((b) => b === 'keyword').length;
    if (branches.length === 0) return null;
    if (embedded === 0) return 'keyword-only';
    if (keyword === 0) return 'hybrid';
    return keyword === branches.length ? 'keyword-only' : 'mixed';
}

/** Why every question ran keyword-only: asked after the run, for the label alone. */
async function keywordOnlyReason(): Promise<string> {
    // The operator's runtime rollback (A5): retrieve() skips the vector branch
    // while it is on, whatever the backend would answer.
    if (await keywordOnlyFlagOn()) return 'the ai.keyword-only-retrieval flag is on';
    try {
        await withTimeout(getEmbeddingProvider().embed({ texts: ['probe'] }), PROBE_TIMEOUT_MS, 'embedding probe');
        return 'no question got a query embedding, although the backend answers now';
    } catch (err) {
        return `no embedding backend (${message(err)})`;
    }
}

/**
 * Run the suite. `ctx` is the runner's offline context: its tenant owns no
 * chunks, so retrieve() reads the GLOBAL catalog alone.
 */
export async function runRetrievalRecall(
    ctx: RequestContext,
    datasetsDir: string,
    opts: RetrievalRecallOptions = {},
): Promise<{ report: RetrievalRecallReport; cases: RetrievalCaseResult[] }> {
    const file = opts.file ?? DEFAULT_RETRIEVAL_DATASET;
    const dataset = loadRetrievalDataset(datasetsDir, file);
    const problems = retrievalDatasetProblems(dataset);
    const id: SuiteIdentity = {
        suite: opts.suiteName ?? DEFAULT_RETRIEVAL_SUITE,
        dataset: file,
        reviewed: datasetReviewed(dataset),
        prefixLength: opts.prefixLength === undefined ? 'default' : opts.prefixLength,
    };
    // Only an explicit arm reaches retrieve(); otherwise it is called with
    // exactly the options production uses.
    const measurement = {
        ...(opts.prefixLength === undefined ? {} : { keywordPrefixLength: opts.prefixLength }),
        ...(opts.languageBonus === undefined ? {} : { languageBonus: opts.languageBonus }),
        ...(opts.keywordWeight === undefined ? {} : { keywordWeight: opts.keywordWeight }),
        ...(opts.applicability === undefined ? {} : { applicability: opts.applicability }),
    };

    const url = process.env.DATABASE_URL;
    if (!url) return notAssessed(id, dataset, 'no database: DATABASE_URL is unset', problems);

    const corpusRefs = GLOBAL_CORPUS.map((e) => e.sourceRef);
    const stored = await readStoredChunks(url, corpusRefs);
    if ('reason' in stored) return notAssessed(id, dataset, stored.reason, problems);

    const embedded = new Set(stored.chunks.filter((c) => c.embedded).map((c) => c.sourceRef)).size;
    const corpusProblem = storedCorpusProblem(stored.chunks);
    if (corpusProblem) return notAssessed(id, dataset, corpusProblem, problems, embedded);

    const refById = new Map(stored.chunks.map((c) => [c.id, c.sourceRef]));

    // Positive control: a query that IS a passage's own opening words must
    // bring that passage back, in either mode (every one of its terms is in
    // the passage, so the keyword branch ranks it at the top). Without it, a read that silently sees no GLOBAL rows
    // — a context or row-security fault — would report recall 0.000 as if
    // it were a measurement.
    const control = GLOBAL_CORPUS[0];
    try {
        const got = await retrieve(ctx, {
            query: control.text.slice(0, 60),
            topK: TOP_K,
            language: control.language,
            ...measurement,
        });
        if (!got.some((ch) => refById.get(ch.id) === control.sourceRef)) {
            return notAssessed(
                id,
                dataset,
                `positive control failed: retrieve() did not return ${control.sourceRef} for its own opening words`,
                problems,
            );
        }
    } catch (err) {
        return notAssessed(id, dataset, `positive control failed: retrieve() threw (${message(err)})`, problems);
    }
    const languageByRef = new Map(GLOBAL_CORPUS.map((e) => [e.sourceRef, e.language]));
    const ranked: Array<RankedRetrieval | null> = [];
    const branches: RetrievalBranch[] = [];
    const cases: RetrievalCaseResult[] = [];
    const perQuestion: QuestionOutcome[] = [];

    for (const c of dataset.cases) {
        let branch: RetrievalBranch = 'keyword';
        try {
            const chunks = await retrieve(ctx, {
                query: c.question,
                topK: TOP_K,
                ...(opts.preference === 'route' ? {} : { language: c.language }),
                ...measurement,
                onBranch: (b) => {
                    branch = b;
                },
            });
            const refs = chunks.map((ch) => refById.get(ch.id) ?? `other:${ch.id}`);
            const r: RankedRetrieval = { relevant: c.relevantRefs, ranked: refs };
            ranked.push(r);
            branches.push(branch);
            const first = refs.findIndex((ref) => c.relevantRefs.includes(ref));
            perQuestion.push({ id: c.id, branch, rank: first < 0 ? null : first + 1 });
            const hit = recallAtK([r], TOP_K) === 1;
            cases.push({
                id: c.id,
                suite: id.suite,
                score: hit ? 1 : 0,
                passed: hit,
                skipped: false,
                judgeSkipped: true,
                detail: `[${branch}] top${TOP_K}=[${refs.join(', ') || 'none'}] relevant=[${c.relevantRefs.join(', ')}]`,
            });
        } catch (err) {
            ranked.push(null);
            cases.push({
                id: c.id,
                suite: id.suite,
                score: null,
                passed: false,
                skipped: true,
                judgeSkipped: true,
                detail: `not assessed (retrieve failed: ${message(err)})`,
            });
        }
    }

    const measured = ranked.filter((r): r is RankedRetrieval => r != null);
    const mode = observedMode(branches, embedded);
    if (mode == null) {
        return notAssessed(id, dataset, 'retrieve() failed for every question', problems, embedded);
    }
    const passages = corpusRefs.length;
    const fellBack = branches.filter((b) => b === 'keyword').length;
    let modeDetail: string;
    if (mode === 'keyword-only') {
        const reason =
            fellBack < branches.length ? `0 of ${passages} passages carry an embedding` : await keywordOnlyReason();
        modeDetail = `keyword branch only: ${reason}`;
    } else if (embedded < passages) {
        return notAssessed(
            id,
            dataset,
            `${embedded} of ${passages} passages embedded (run npm run rag:ingest)`,
            problems,
            embedded,
        );
    } else if (mode === 'mixed') {
        modeDetail = `mixed: ${fellBack} of ${branches.length} questions fell back to the keyword branch, the rest were hybrid`;
    } else {
        modeDetail = 'hybrid (vector + keyword): every question had a query embedding and every passage carries one';
    }

    return {
        report: {
            ...id,
            assessed: true,
            mode,
            modeDetail,
            keywordQuestions: mode === 'keyword-only' ? branches.length : fellBack,
            failedQuestions: ranked.length - measured.length,
            passagesEmbedded: embedded,
            questions: dataset.cases.length,
            passages,
            passagesCovered: new Set(dataset.cases.flatMap((c) => c.relevantRefs)).size,
            ...recallReport(measured, (ref) => languageByRef.get(ref)),
            datasetProblems: problems,
            perQuestion,
        },
        cases,
    };
}
