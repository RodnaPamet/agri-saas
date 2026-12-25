/**
 * Answer grading for the knowledge base (roadmap A4, 2026-12-18).
 *
 * Retrieval recall says whether the right passage comes back. This says
 * whether the ANSWER built from it is right. For every case of a retrieval
 * dataset whose reference answers are reviewed (or, when the caller says so,
 * drafts, and then the report says UNREVIEWED), it runs the real answer path
 * (`askKnowledgeBase`: retrieve → build the cited prompt → the routed model)
 * and grades the answer on three criteria:
 *
 *   - agrees    — a judge model finds it consistent with the reviewed
 *                 reference answer: it states the reference's key facts and
 *                 contradicts none of them;
 *   - supported — the judge finds every claim in it supported by the sources
 *                 it CITES. The judge is shown those and no others, and an
 *                 answer that cites nothing is not supported, whatever the
 *                 judge says. Until 2026-12-24 the judge saw every retrieved
 *                 source, so earlier figures for this criterion, and the pass
 *                 rate built on it, are not comparable with later ones;
 *   - cites     — decided in CODE, not by the judge: the answer cites at
 *                 least one source number whose passage is a labelled one.
 *
 * Counted beside them, not part of the pass: whether the answer is written in
 * the question's language (decided in code, by its letters), and what the
 * answer and its judgement cost in tokens and dollars.
 *
 * A case passes when all three hold. The "not in my sources" reply fails
 * `agrees` by construction: every case here has an answer in the corpus.
 *
 * Not assessed, never zero (rule: an empty population is not a score):
 *   - the dataset's reference answers are not all reviewed;
 *   - no judge is configured;
 *   - no database, or the stored GLOBAL corpus is missing passages or holds
 *     another text than this build's (the references were reviewed for ours);
 *   - every case failed to answer or to be judged.
 * A single case whose answer or judgement fails is left out of the
 * population and counted (`notAssessed`, with the reason's code), never scored.
 *
 * Every run says what it measured: the branch retrieval really ran, the models
 * that answered (a provider error fails over to another model) and the judge.
 * The response cache is bypassed (`askKnowledgeBase`'s `measure`), so a second
 * run is a second sample and not the first one graded again. Query embeddings
 * may still come from their cache: the same model gives the same vector.
 *
 * The safety check `askAdvisor` adds on the live route is not graded here.
 *
 * With a `spend` guard the run stops before a case that could pass its limit,
 * and says so. Without one it does not stop.
 *
 * Counted, never timed. Figures only leave this module (the one exception is
 * `onTranscript`, for the private file the two-person grading sheet is made
 * from): case ids, grades,
 * model ids and error codes, but no question, answer, passage or error text
 * (an error can quote a value from the environment).
 */
import { z } from 'zod';
import type { AiProvider } from '@/app-layer/ai/provider';
import type { AiUsage } from '@/app-layer/ai/provider/types';
import { estimateCostMicros } from '@/app-layer/ai/cost';
import { citedSourceNumbers } from '@/app-layer/ai/safety/answer-support';
import { advisoryLocale } from '@/app-layer/ai/safety/disclaimer';
import { askKnowledgeBase, type AskKnowledgeBaseOptions, type AskKnowledgeBaseResult } from '@/app-layer/usecases/rag';
import type { RetrievalBranch } from '@/app-layer/ai/rag/retrieve';
import type { RequestContext } from '@/app-layer/types';
import { isAppError } from '@/lib/errors/types';
import { isNoSourcesAnswer } from '@/app-layer/ai/rag/build-context';
import { GLOBAL_CORPUS } from '../../rag/corpus';
import {
    loadRetrievalDataset,
    observedMode,
    readStoredChunks,
    storedCorpusProblem,
    type RetrievalCase,
    type RetrievalDataset,
    type RetrievalMode,
} from './retrieval-recall';
import { answerReserveMicros, judgeReserveMicros, JUDGE_MAX_TOKENS, type SpendGuard } from './spend';

/** A dataset case as answer grading reads it. */
export interface GradedCase extends RetrievalCase {
    referenceAnswer?: string;
    referenceStatus?: string;
}

/** True when every case carries a non-empty reference answer, reviewed or not. */
export function hasReferences(dataset: RetrievalDataset): boolean {
    const cases = dataset.cases as GradedCase[];
    return (
        cases.length > 0 &&
        cases.every((c) => typeof c.referenceAnswer === 'string' && c.referenceAnswer.trim().length > 0)
    );
}

/** True only when every case carries a reviewed, non-empty reference answer. */
export function referencesReviewed(dataset: RetrievalDataset): boolean {
    return (
        hasReferences(dataset) &&
        (dataset.cases as GradedCase[]).every(
            (c) => typeof c.referenceStatus === 'string' && /^reviewed\b/i.test(c.referenceStatus.trim()),
        )
    );
}

/**
 * The language an answer is written in, by its letters: more Cyrillic than
 * Latin is Bulgarian. Citations, digits and an index's name do not decide it.
 */
export function answerLanguage(answer: string): 'bg' | 'en' | null {
    const cyrillic = (answer.match(/\p{Script=Cyrillic}/gu) ?? []).length;
    const latin = (answer.match(/\p{Script=Latin}/gu) ?? []).length;
    if (cyrillic + latin === 0) return null;
    return cyrillic >= latin ? 'bg' : 'en';
}

/**
 * Whether the answer cites a labelled passage. `sourceRefs[i]` is the
 * sourceRef of the answer's source number i+1 (null when the chunk is not a
 * GLOBAL corpus passage).
 */
export function citesLabelled(
    answer: string,
    sourceRefs: readonly (string | null)[],
    relevant: readonly string[],
): boolean {
    // The same reading of `[1]`, `[1, 2]` and `[1-3]` the product's guard uses.
    for (const n of citedSourceNumbers(answer, sourceRefs.length)) {
        const ref = sourceRefs[n - 1];
        if (ref != null && relevant.includes(ref)) return true;
    }
    return false;
}

export const JudgeVerdictSchema = z.object({
    agrees: z.boolean(),
    supported: z.boolean(),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

const JUDGE_SYSTEM =
    'You grade an agronomy assistant\'s answer. You are given the question, a reviewed reference answer, ' +
    'the numbered sources the assistant\'s answer cites, and the answer. Decide two things. ' +
    '"agrees": true when the answer states the reference answer\'s key facts and contradicts none of them ' +
    '(different wording, order or extra correct detail is fine; a refusal or a missing key fact is false). ' +
    '"supported": true when every claim in the answer is supported by the cited sources shown; ' +
    'false when it adds any fact, figure or recommendation the sources do not contain. ' +
    'Respond as JSON only: { "agrees": boolean, "supported": boolean }.';

/**
 * What went wrong, in words that carry no value: our own refusals by their code
 * (`AI_BUDGET_EXCEEDED`, `RATE_LIMITED`), anything else by its class and, when
 * the provider gave one, the HTTP status. Never the message.
 */
export function failureLabel(err: unknown): string {
    if (isAppError(err)) return err.code;
    if (!(err instanceof Error)) return 'unknown';
    const status = (err as { status?: unknown }).status;
    const name = err.name === 'Error' ? err.constructor.name : err.name;
    return typeof status === 'number' ? `${name} ${status}` : name;
}

/** Ask the judge. A judge that fails, or gives no valid verdict, says which. */
export async function judgeAnswer(
    judge: AiProvider,
    question: string,
    reference: string,
    sources: readonly string[],
    answer: string,
): Promise<(JudgeVerdict | { failure: string }) & { usage?: AiUsage }> {
    const cited = [...citedSourceNumbers(answer, sources.length)].sort((x, y) => x - y);
    let usage: AiUsage | undefined;
    const user = [
        `Question: ${question}`,
        `Reference answer: ${reference}`,
        'Sources the answer cites:',
        ...(cited.length === 0 ? ['(none)'] : cited.map((n) => `[${n}] ${sources[n - 1].replace(/\s+/g, ' ').trim()}`)),
        `Assistant's answer: ${answer}`,
    ].join('\n');
    try {
        const completion = await judge.complete({
            messages: [
                { role: 'system', content: JUDGE_SYSTEM },
                { role: 'user', content: user },
            ],
            schema: JudgeVerdictSchema,
            maxTokens: JUDGE_MAX_TOKENS,
        });
        usage = completion.usage;
        const parsed = JudgeVerdictSchema.safeParse(completion.parsed);
        if (!parsed.success) return { failure: 'judge: no valid verdict', usage };
        // Nothing cited is nothing supported: not a question for the judge.
        return { ...parsed.data, supported: parsed.data.supported && cited.length > 0, usage };
    } catch (err) {
        return { failure: `judge: ${failureLabel(err)}`, usage };
    }
}

/** One graded case. */
export interface CaseGrade {
    id: string;
    agrees: boolean;
    supported: boolean;
    cites: boolean;
    noSources: boolean;
    /** The answer is in the question's language. The fixed refusal is not judged on it. */
    sameLanguage: boolean | null;
    /** Tokens and cost of the answer alone; null when the provider reported none. */
    answerTokens: number | null;
    answerCostMicros: number | null;
}

export interface GradeFigures {
    /** Cases graded (answered AND judged). */
    graded: number;
    agrees: number;
    supported: number;
    cites: number;
    /** All three criteria. */
    passed: number;
    /** Answers that were the fixed "not in my sources" reply. */
    noSources: number;
    /** passed / graded, or null when nothing was graded. */
    passRate: number | null;
    /** Answers in another language than the question, of those with a language. */
    otherLanguage: number;
    /** Mean tokens and cost of an answer, over the answers that reported them; null when none did. */
    meanAnswerTokens: number | null;
    meanAnswerCostMicros: number | null;
}

const mean = (values: ReadonlyArray<number | null>): number | null => {
    const known = values.filter((v): v is number => v !== null);
    return known.length === 0 ? null : Math.round(known.reduce((a, v) => a + v, 0) / known.length);
};

export function gradeFigures(grades: readonly CaseGrade[]): GradeFigures {
    const count = (p: (g: CaseGrade) => boolean) => grades.filter(p).length;
    const passed = count((g) => g.agrees && g.supported && g.cites);
    return {
        graded: grades.length,
        agrees: count((g) => g.agrees),
        supported: count((g) => g.supported),
        cites: count((g) => g.cites),
        passed,
        noSources: count((g) => g.noSources),
        passRate: grades.length === 0 ? null : passed / grades.length,
        otherLanguage: count((g) => g.sameLanguage === false),
        meanAnswerTokens: mean(grades.map((g) => g.answerTokens)),
        meanAnswerCostMicros: mean(grades.map((g) => g.answerCostMicros)),
    };
}

export interface AnswerGradingReport {
    dataset: string;
    /** False: graded against draft references nobody has reviewed. */
    reviewed: boolean;
    prefixLength: number | null | 'default';
    assessed: boolean;
    /** Why not assessed (figures-free); null when assessed. */
    reason: string | null;
    questions: number;
    /** Cases whose answer or judgement failed. */
    notAssessed: number;
    /** Those cases by reason: an error code or class, never a message. */
    notAssessedReasons: Record<string, number>;
    /** Questions not asked because the next one could have passed the spending limit. */
    notRunAtSpendLimit: number;
    /**
     * The branches retrieval ran over the answered cases. `mixed` is a hybrid
     * run in which `keyword` cases fell back; do not compare it as hybrid.
     */
    retrieval: { mode: RetrievalMode | null; hybrid: number; keyword: number };
    /** Stored passages carrying a vector, of all; `null` when not read. */
    passagesEmbedded: { embedded: number; of: number } | null;
    /** Which model answered how many cases. More than one means a failover. */
    answerModels: Record<string, number>;
    /** Answers served from the response cache. The run bypasses it, so 0. */
    cachedAnswers: number;
    /** The judge's model id; `null` when there is no judge or it is not named. */
    judge: string | null;
    figures: GradeFigures;
    /** Per case, to compare two runs question by question. */
    cases: CaseGrade[];
}

export interface AnswerGradingOptions {
    file: string;
    /** Measurement only: keyword prefix forwarded to retrieve(). */
    prefixLength?: number | null;
    /** `route` prefers Bulgarian whatever the question's language, as the live route does. */
    preference?: 'question' | 'route';
    /** Measurement only: retrieval arms forwarded to retrieve(). */
    retrieve?: NonNullable<AskKnowledgeBaseOptions['measure']>['retrieve'];
    /** The judge; null means "not configured" (NOT ASSESSED). */
    judge: AiProvider | null;
    /** The judge's model id, for the report. */
    judgeModel?: string | null;
    /** Test seams; production uses the real ones. */
    answer?: typeof askKnowledgeBase;
    readChunks?: typeof readStoredChunks;
    databaseUrl?: string | undefined;
    /** Grade against draft references too; the report then says `reviewed: false`. */
    allowDraftReferences?: boolean;
    /** The hard spending stop. */
    spend?: SpendGuard;
    /** Told each graded answer in full, for a private file. Never for a record. */
    onTranscript?: (entry: TranscriptEntry) => void;
}

/** One graded answer as a person would read it. Holds text: never committed. */
export interface TranscriptEntry {
    dataset: string;
    id: string;
    question: string;
    referenceAnswer: string;
    referenceReviewed: boolean;
    answer: string;
    /** The passages the answer cites, by its own numbers. */
    cited: Array<{ number: number; text: string }>;
    judge: { agrees: boolean; supported: boolean };
    passed: boolean;
}

/** What a run gathered, whether or not it could be assessed. */
interface RunTally {
    grades: CaseGrade[];
    branches: RetrievalBranch[];
    answerModels: Record<string, number>;
    cachedAnswers: number;
    failures: Record<string, number>;
    notRun: number;
    passagesEmbedded: AnswerGradingReport['passagesEmbedded'];
}

const emptyTally = (): RunTally => ({
    grades: [],
    branches: [],
    answerModels: {},
    cachedAnswers: 0,
    failures: {},
    notRun: 0,
    passagesEmbedded: null,
});

const count = (into: Record<string, number>, key: string) => {
    into[key] = (into[key] ?? 0) + 1;
};

function report(
    opts: AnswerGradingOptions,
    dataset: RetrievalDataset,
    reason: string | null,
    tally: RunTally = emptyTally(),
): AnswerGradingReport {
    const keyword = tally.branches.filter((b) => b === 'keyword').length;
    const cases = reason === null ? tally.grades : [];
    return {
        dataset: opts.file,
        reviewed: referencesReviewed(dataset),
        prefixLength: opts.prefixLength === undefined ? 'default' : opts.prefixLength,
        assessed: reason === null,
        reason,
        questions: dataset.cases.length,
        notAssessed: Object.values(tally.failures).reduce((a, n) => a + n, 0),
        notAssessedReasons: tally.failures,
        notRunAtSpendLimit: tally.notRun,
        retrieval: {
            mode: observedMode(tally.branches, tally.passagesEmbedded?.embedded ?? 0),
            hybrid: tally.branches.length - keyword,
            keyword,
        },
        passagesEmbedded: tally.passagesEmbedded,
        answerModels: tally.answerModels,
        cachedAnswers: tally.cachedAnswers,
        judge: opts.judge ? (opts.judgeModel ?? null) : null,
        figures: gradeFigures(cases),
        cases,
    };
}

export async function runAnswerGrading(
    ctx: RequestContext,
    datasetsDir: string,
    opts: AnswerGradingOptions,
): Promise<AnswerGradingReport> {
    const dataset = loadRetrievalDataset(datasetsDir, opts.file);
    if (!(opts.allowDraftReferences ? hasReferences(dataset) : referencesReviewed(dataset))) {
        return report(opts, dataset, 'reference answers not reviewed');
    }
    if (!opts.judge) return report(opts, dataset, 'no judge configured');

    const url = 'databaseUrl' in opts ? opts.databaseUrl : process.env.DATABASE_URL;
    if (!url) return report(opts, dataset, 'no database');
    const corpusRefs = GLOBAL_CORPUS.map((e) => e.sourceRef);
    const stored = await (opts.readChunks ?? readStoredChunks)(url, corpusRefs);
    if ('reason' in stored) return report(opts, dataset, 'corpus unreadable');
    const tally = emptyTally();
    const embedded = new Set(stored.chunks.filter((c) => c.embedded).map((c) => c.sourceRef)).size;
    tally.passagesEmbedded = { embedded, of: corpusRefs.length };
    const corpusProblem = storedCorpusProblem(stored.chunks);
    if (corpusProblem) return report(opts, dataset, corpusProblem, tally);
    const refById = new Map(stored.chunks.map((c) => [c.id, c.sourceRef]));
    const answer = opts.answer ?? askKnowledgeBase;
    const measurement = opts.prefixLength === undefined ? {} : { keywordPrefixLength: opts.prefixLength };

    const answerReserve = answerReserveMicros();
    // An unnamed judge is charged as the answer is: more, never nothing.
    const judgeReserve = opts.judgeModel ? judgeReserveMicros(opts.judgeModel) : answerReserve;

    for (const [index, c] of (dataset.cases as GradedCase[]).entries()) {
        if (opts.spend && !opts.spend.canAfford(answerReserve + judgeReserve)) {
            tally.notRun = dataset.cases.length - index;
            break;
        }
        let res: AskKnowledgeBaseResult;
        const seen: { branch?: RetrievalBranch; by?: { model: string; cacheHit: boolean; usage: AiUsage | undefined } } = {};
        try {
            res = await answer(ctx, c.question, {
                ...(opts.preference === 'route' ? {} : { language: c.language }),
                ...measurement,
                measure: {
                    ...(opts.retrieve ? { retrieve: opts.retrieve } : {}),
                    onBranch: (branch) => {
                        seen.branch = branch;
                    },
                    onAnswered: (by) => {
                        seen.by = by;
                    },
                },
            });
        } catch (err) {
            // A failed call may have been charged; its cost is unknown.
            opts.spend?.charge(null, undefined, answerReserve);
            count(tally.failures, failureLabel(err));
            continue;
        }
        if (seen.by) opts.spend?.charge(seen.by.model, seen.by.usage, answerReserve);
        if (seen.branch) tally.branches.push(seen.branch);
        if (seen.by) {
            count(tally.answerModels, seen.by.model);
            if (seen.by.cacheHit) tally.cachedAnswers++;
        }
        // The same rule as retrieval recall: a half-embedded corpus is neither
        // arm. Stopped here, before a hundred more answers are paid for.
        if (seen.branch === 'hybrid' && embedded > 0 && embedded < corpusRefs.length) {
            return report(opts, dataset, `${embedded} of ${corpusRefs.length} passages embedded (run npm run rag:ingest)`, tally);
        }
        const noSources = isNoSourcesAnswer(res.answer);
        const sourceRefs = res.sources.map((s) => refById.get(s.id) ?? null);
        const cites = citesLabelled(res.answer, sourceRefs, c.relevantRefs);
        const verdict = await judgeAnswer(
            opts.judge,
            c.question,
            c.referenceAnswer as string,
            res.sources.map((s) => s.text),
            res.answer,
        );
        opts.spend?.charge(opts.judgeModel ?? null, verdict.usage, judgeReserve);
        if ('failure' in verdict) {
            count(tally.failures, verdict.failure);
            continue;
        }
        const agrees = verdict.agrees && !noSources;
        const { supported } = verdict;
        const usage = seen.by?.usage;
        const language = noSources ? null : answerLanguage(res.answer);
        tally.grades.push({
            id: c.id,
            agrees,
            supported,
            cites,
            noSources,
            sameLanguage: language === null ? null : language === advisoryLocale(c.question),
            answerTokens: usage?.totalTokens ?? null,
            answerCostMicros: seen.by && usage ? estimateCostMicros(seen.by.model, usage) : null,
        });
        opts.onTranscript?.({
            dataset: opts.file,
            id: c.id,
            question: c.question,
            referenceAnswer: c.referenceAnswer as string,
            referenceReviewed: /^reviewed\b/i.test(c.referenceStatus?.trim() ?? ''),
            answer: res.answer,
            cited: [...citedSourceNumbers(res.answer, res.sources.length)]
                .sort((x, y) => x - y)
                .map((n) => ({ number: n, text: res.sources[n - 1].text })),
            judge: { agrees, supported },
            passed: agrees && supported && cites,
        });
    }
    if (tally.grades.length === 0) {
        const reason =
            tally.notRun === dataset.cases.length
                ? 'the spending limit leaves no room for one question'
                : 'no case could be answered and judged';
        return report(opts, dataset, reason, tally);
    }
    return report(opts, dataset, null, tally);
}
