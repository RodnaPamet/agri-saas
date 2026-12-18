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
 * unreachable server, an unmigrated schema, a corpus not (fully) ingested — is
 * reported as NOT ASSESSED with that reason, and the suite's mean is `null`.
 * It never reports a number it did not measure. The CI job
 * `AI evals (non-blocking)` has no database, so there it is not assessed.
 *
 * ## The mode is part of the figure
 *
 * `retrieve()` degrades to its keyword branch alone when the embedding
 * provider fails, and it does so silently (a log line). So before measuring,
 * the suite asks the SAME provider `retrieve()` will use for one embedding:
 *
 *   - it answers, and every labelled passage carries an embedding → `hybrid`;
 *   - otherwise → `keyword-only`, with the reason.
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
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { getEmbeddingProvider } from '@/app-layer/ai/provider';
import { retrieve } from '@/app-layer/ai/rag/retrieve';
import type { RequestContext } from '@/app-layer/types';
import { GLOBAL_CORPUS, type CorpusEntry } from '../../rag/corpus';
import { recallAtK, restrictRelevant, type RankedRetrieval } from './score';

/** The cut-offs reported. retrieve() is asked for the largest. */
export const RECALL_KS = [1, 3, 5] as const;
const TOP_K = Math.max(...RECALL_KS);
const PROBE_TIMEOUT_MS = 10_000;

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
    cases: RetrievalCase[];
}

export interface RecallFigures {
    at1: number | null;
    at3: number | null;
    at5: number | null;
    /** Questions in this split's population. */
    questions: number;
}

export type RetrievalMode = 'hybrid' | 'keyword-only';

export interface RetrievalRecallReport {
    assessed: boolean;
    mode: RetrievalMode | null;
    /** Why this mode (or why not assessed), in words. */
    modeDetail: string;
    questions: number;
    passages: number;
    passagesCovered: number;
    overall: RecallFigures;
    /** Split by the language of the relevant passage (questions are Bulgarian). */
    byPassageLanguage: { bg: RecallFigures; en: RecallFigures };
    datasetProblems: string[];
}

/** One case's outcome, in the runner's CaseResult shape. */
export interface RetrievalCaseResult {
    id: string;
    suite: 'retrieval-recall';
    score: number | null;
    passed: boolean;
    skipped: boolean;
    judgeSkipped: boolean;
    detail: string;
}

export function loadRetrievalDataset(datasetsDir: string): RetrievalDataset {
    return JSON.parse(readFileSync(join(datasetsDir, 'retrieval-recall.json'), 'utf8')) as RetrievalDataset;
}

/**
 * Labels that cannot be right: a ref the corpus does not hold, a case with no
 * ref, a passage no question covers. Pure — the unit test holds it empty.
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
    for (const e of corpus) {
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

function notAssessed(
    dataset: RetrievalDataset,
    reason: string,
    problems: string[],
): { report: RetrievalRecallReport; cases: RetrievalCaseResult[] } {
    return {
        report: {
            assessed: false,
            mode: null,
            modeDetail: `not assessed: ${reason}`,
            questions: dataset.cases.length,
            passages: GLOBAL_CORPUS.length,
            passagesCovered: new Set(dataset.cases.flatMap((c) => c.relevantRefs)).size,
            overall: EMPTY,
            byPassageLanguage: { bg: EMPTY, en: EMPTY },
            datasetProblems: problems,
        },
        cases: dataset.cases.map((c) => ({
            id: c.id,
            suite: 'retrieval-recall',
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

interface StoredChunk {
    id: string;
    sourceRef: string;
    embedded: boolean;
}

/** Read the labelled passages' GLOBAL chunks, or say why they cannot be read. */
async function readStoredChunks(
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
        const res = await client.query<{ id: string; sourceRef: string; embedded: boolean }>(
            `SELECT "id", "sourceRef", ("embedding" IS NOT NULL) AS "embedded"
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
 * Run the suite. `ctx` is the runner's offline context: its tenant owns no
 * chunks, so retrieve() reads the GLOBAL catalog alone.
 */
export async function runRetrievalRecall(
    ctx: RequestContext,
    datasetsDir: string,
): Promise<{ report: RetrievalRecallReport; cases: RetrievalCaseResult[] }> {
    const dataset = loadRetrievalDataset(datasetsDir);
    const problems = retrievalDatasetProblems(dataset);

    const url = process.env.DATABASE_URL;
    if (!url) return notAssessed(dataset, 'no database: DATABASE_URL is unset', problems);

    const corpusRefs = GLOBAL_CORPUS.map((e) => e.sourceRef);
    const stored = await readStoredChunks(url, corpusRefs);
    if ('reason' in stored) return notAssessed(dataset, stored.reason, problems);

    const present = new Set(stored.chunks.map((c) => c.sourceRef));
    const missing = corpusRefs.filter((r) => !present.has(r));
    if (missing.length > 0) {
        return notAssessed(
            dataset,
            `GLOBAL corpus not ingested: ${present.size} of ${corpusRefs.length} passages present (run npm run rag:ingest)`,
            problems,
        );
    }

    // Which branch will retrieve() actually run? Ask its own provider.
    let mode: RetrievalMode;
    let modeDetail: string;
    const embeddedRefs = new Set(stored.chunks.filter((c) => c.embedded).map((c) => c.sourceRef));
    try {
        await withTimeout(getEmbeddingProvider().embed({ texts: ['probe'] }), PROBE_TIMEOUT_MS, 'embedding probe');
        if (embeddedRefs.size === corpusRefs.length) {
            mode = 'hybrid';
            modeDetail = 'hybrid (vector + keyword): the embedding backend answered and every passage carries an embedding';
        } else {
            mode = 'keyword-only';
            modeDetail = `keyword branch only: the embedding backend answered, but only ${embeddedRefs.size} of ${corpusRefs.length} passages carry an embedding`;
        }
    } catch (err) {
        mode = 'keyword-only';
        modeDetail = `keyword branch only: no embedding backend (${message(err)})`;
    }

    const refById = new Map(stored.chunks.map((c) => [c.id, c.sourceRef]));

    // Positive control: a query that IS a passage's own opening words must
    // bring that passage back, in either mode (every one of its terms is in
    // the passage, so the keyword branch ranks it at the top). Without it, a read that silently sees no GLOBAL rows
    // — a context or row-security fault — would report recall 0.000 as if
    // it were a measurement.
    const control = GLOBAL_CORPUS[0];
    try {
        const got = await retrieve(ctx, { query: control.text.slice(0, 60), topK: TOP_K, language: control.language });
        if (!got.some((ch) => refById.get(ch.id) === control.sourceRef)) {
            return notAssessed(
                dataset,
                `positive control failed: retrieve() did not return ${control.sourceRef} for its own opening words`,
                problems,
            );
        }
    } catch (err) {
        return notAssessed(dataset, `positive control failed: retrieve() threw (${message(err)})`, problems);
    }
    const languageByRef = new Map(GLOBAL_CORPUS.map((e) => [e.sourceRef, e.language]));
    const ranked: Array<RankedRetrieval | null> = [];
    const cases: RetrievalCaseResult[] = [];

    for (const c of dataset.cases) {
        try {
            const chunks = await retrieve(ctx, { query: c.question, topK: TOP_K, language: c.language });
            const refs = chunks.map((ch) => refById.get(ch.id) ?? `other:${ch.id}`);
            const r: RankedRetrieval = { relevant: c.relevantRefs, ranked: refs };
            ranked.push(r);
            const hit = recallAtK([r], TOP_K) === 1;
            cases.push({
                id: c.id,
                suite: 'retrieval-recall',
                score: hit ? 1 : 0,
                passed: hit,
                skipped: false,
                judgeSkipped: true,
                detail: `[${mode}] top${TOP_K}=[${refs.join(', ') || 'none'}] relevant=[${c.relevantRefs.join(', ')}]`,
            });
        } catch (err) {
            ranked.push(null);
            cases.push({
                id: c.id,
                suite: 'retrieval-recall',
                score: null,
                passed: false,
                skipped: true,
                judgeSkipped: true,
                detail: `not assessed (retrieve failed: ${message(err)})`,
            });
        }
    }

    const measured = ranked.filter((r): r is RankedRetrieval => r != null);
    if (measured.length === 0) return notAssessed(dataset, 'retrieve() failed for every question', problems);

    return {
        report: {
            assessed: true,
            mode,
            modeDetail,
            questions: dataset.cases.length,
            passages: GLOBAL_CORPUS.length,
            passagesCovered: new Set(dataset.cases.flatMap((c) => c.relevantRefs)).size,
            ...recallReport(measured, (ref) => languageByRef.get(ref)),
            datasetProblems: problems,
        },
        cases,
    };
}
