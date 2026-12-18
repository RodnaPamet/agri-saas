/**
 * Answer grading for the knowledge base (roadmap A4, 2026-12-18).
 *
 * Retrieval recall says whether the right passage comes back. This says
 * whether the ANSWER built from it is right. For every case of a retrieval
 * dataset whose reference answers are reviewed, it runs the real answer path
 * (`askKnowledgeBase`: retrieve → build the cited prompt → the routed model)
 * and grades the answer on three criteria:
 *
 *   - agrees    — a judge model finds it consistent with the reviewed
 *                 reference answer: it states the reference's key facts and
 *                 contradicts none of them;
 *   - supported — the judge finds every claim in it supported by the numbered
 *                 sources the answer was given (no outside knowledge);
 *   - cites     — decided in CODE, not by the judge: the answer cites at
 *                 least one source number whose passage is a labelled one.
 *
 * A case passes when all three hold. The "not in my sources" reply fails
 * `agrees` by construction: every case here has an answer in the corpus.
 *
 * Not assessed, never zero (rule: an empty population is not a score):
 *   - the dataset's reference answers are not all reviewed;
 *   - no judge is configured;
 *   - no database, or the GLOBAL corpus is not ingested;
 *   - every case failed to answer or to be judged.
 * A single case whose answer or judgement fails is left out of the
 * population and counted (`notAssessed`), never scored.
 *
 * Counted, never timed. Figures only leave this module: no question, answer,
 * passage or error text (an error can quote a value from the environment).
 */
import { z } from 'zod';
import type { AiProvider } from '@/app-layer/ai/provider';
import { askKnowledgeBase, type AskKnowledgeBaseResult } from '@/app-layer/usecases/rag';
import type { RequestContext } from '@/app-layer/types';
import { NO_SOURCES_ANSWER } from '@/app-layer/ai/rag/build-context';
import { GLOBAL_CORPUS } from '../../rag/corpus';
import {
    loadRetrievalDataset,
    readStoredChunks,
    type RetrievalCase,
    type RetrievalDataset,
} from './retrieval-recall';

/** A dataset case as answer grading reads it. */
export interface GradedCase extends RetrievalCase {
    referenceAnswer?: string;
    referenceStatus?: string;
}

/** True only when every case carries a reviewed, non-empty reference answer. */
export function referencesReviewed(dataset: RetrievalDataset): boolean {
    const cases = dataset.cases as GradedCase[];
    return (
        cases.length > 0 &&
        cases.every(
            (c) =>
                typeof c.referenceAnswer === 'string' &&
                c.referenceAnswer.trim().length > 0 &&
                typeof c.referenceStatus === 'string' &&
                /^reviewed\b/i.test(c.referenceStatus.trim()),
        )
    );
}

/** The source numbers an answer cites, as `[n]` or `[n][m]`. */
export function citedNumbers(answer: string): Set<number> {
    const out = new Set<number>();
    for (const m of answer.matchAll(/\[(\d{1,3})\]/g)) out.add(Number(m[1]));
    return out;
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
    for (const n of citedNumbers(answer)) {
        const ref = sourceRefs[n - 1];
        if (ref != null && relevant.includes(ref)) return true;
    }
    return false;
}

/** The model's fixed refusal, compared after trimming. */
export function isNoSourcesAnswer(answer: string): boolean {
    return answer.trim() === NO_SOURCES_ANSWER;
}

export const JudgeVerdictSchema = z.object({
    agrees: z.boolean(),
    supported: z.boolean(),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

const JUDGE_SYSTEM =
    'You grade an agronomy assistant\'s answer. You are given the question, a reviewed reference answer, ' +
    'the numbered sources the assistant was given, and the assistant\'s answer. Decide two things. ' +
    '"agrees": true when the answer states the reference answer\'s key facts and contradicts none of them ' +
    '(different wording, order or extra correct detail is fine; a refusal or a missing key fact is false). ' +
    '"supported": true when every claim in the answer is supported by the numbered sources; ' +
    'false when it adds any fact, figure or recommendation the sources do not contain. ' +
    'Respond as JSON only: { "agrees": boolean, "supported": boolean }.';

/** Ask the judge. Returns null when it gives no valid verdict. */
export async function judgeAnswer(
    judge: AiProvider,
    question: string,
    reference: string,
    sources: readonly string[],
    answer: string,
): Promise<JudgeVerdict | null> {
    const user = [
        `Question: ${question}`,
        `Reference answer: ${reference}`,
        'Sources:',
        ...sources.map((t, i) => `[${i + 1}] ${t.replace(/\s+/g, ' ').trim()}`),
        `Assistant's answer: ${answer}`,
    ].join('\n');
    try {
        const completion = await judge.complete({
            messages: [
                { role: 'system', content: JUDGE_SYSTEM },
                { role: 'user', content: user },
            ],
            schema: JudgeVerdictSchema,
        });
        const parsed = JudgeVerdictSchema.safeParse(completion.parsed);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

/** One case's grade; `null` fields when the case was not assessed. */
export interface CaseGrade {
    agrees: boolean;
    supported: boolean;
    cites: boolean;
    noSources: boolean;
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
}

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
    };
}

export interface AnswerGradingReport {
    dataset: string;
    prefixLength: number | null | 'default';
    assessed: boolean;
    /** Why not assessed (figures-free); null when assessed. */
    reason: string | null;
    questions: number;
    /** Cases whose answer or judgement failed. */
    notAssessed: number;
    figures: GradeFigures;
}

export interface AnswerGradingOptions {
    file: string;
    /** Measurement only: keyword prefix forwarded to retrieve(). */
    prefixLength?: number | null;
    /** The judge; null means "not configured" (NOT ASSESSED). */
    judge: AiProvider | null;
    /** Test seams; production uses the real ones. */
    answer?: typeof askKnowledgeBase;
    readChunks?: typeof readStoredChunks;
    databaseUrl?: string | undefined;
}

function report(
    opts: AnswerGradingOptions,
    dataset: RetrievalDataset,
    reason: string | null,
    grades: CaseGrade[],
    notAssessed: number,
): AnswerGradingReport {
    return {
        dataset: opts.file,
        prefixLength: opts.prefixLength === undefined ? 'default' : opts.prefixLength,
        assessed: reason === null,
        reason,
        questions: dataset.cases.length,
        notAssessed,
        figures: gradeFigures(reason === null ? grades : []),
    };
}

export async function runAnswerGrading(
    ctx: RequestContext,
    datasetsDir: string,
    opts: AnswerGradingOptions,
): Promise<AnswerGradingReport> {
    const dataset = loadRetrievalDataset(datasetsDir, opts.file);
    if (!referencesReviewed(dataset)) return report(opts, dataset, 'reference answers not reviewed', [], 0);
    if (!opts.judge) return report(opts, dataset, 'no judge configured', [], 0);

    const url = 'databaseUrl' in opts ? opts.databaseUrl : process.env.DATABASE_URL;
    if (!url) return report(opts, dataset, 'no database', [], 0);
    const corpusRefs = GLOBAL_CORPUS.map((e) => e.sourceRef);
    const stored = await (opts.readChunks ?? readStoredChunks)(url, corpusRefs);
    if ('reason' in stored) return report(opts, dataset, 'corpus unreadable', [], 0);
    if (new Set(stored.chunks.map((c) => c.sourceRef)).size !== corpusRefs.length) {
        return report(opts, dataset, 'GLOBAL corpus not ingested', [], 0);
    }
    const refById = new Map(stored.chunks.map((c) => [c.id, c.sourceRef]));
    const answer = opts.answer ?? askKnowledgeBase;
    const measurement = opts.prefixLength === undefined ? {} : { keywordPrefixLength: opts.prefixLength };

    const grades: CaseGrade[] = [];
    let notAssessed = 0;
    for (const c of dataset.cases as GradedCase[]) {
        let res: AskKnowledgeBaseResult;
        try {
            res = await answer(ctx, c.question, { language: c.language, ...measurement });
        } catch {
            notAssessed++;
            continue;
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
        if (!verdict) {
            notAssessed++;
            continue;
        }
        grades.push({ agrees: verdict.agrees && !noSources, supported: verdict.supported, cites, noSources });
    }
    if (grades.length === 0) return report(opts, dataset, 'no case could be answered and judged', [], notAssessed);
    return report(opts, dataset, null, grades, notAssessed);
}

/** `[]` is the shipped prefix; otherwise each argument is a length or `none`. */
export function parsePrefixes(args: readonly string[]): Array<number | null | undefined> {
    if (args.length === 0) return [undefined];
    return args.map((a) => {
        if (a === 'none') return null;
        const n = Number(a);
        if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error(`bad prefix: ${a}`);
        return n;
    });
}
