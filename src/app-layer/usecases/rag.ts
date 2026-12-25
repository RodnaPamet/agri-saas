/**
 * RAG usecase (feat/ai-rag) — `askKnowledgeBase`.
 *
 * The grounded-answer entry point: retrieve the most relevant
 * KnowledgeChunks (tenant-private + GLOBAL licensed catalog), build a
 * citation-forcing system prompt, and ask the general model. The result
 * is a cited answer plus the sources it was grounded in — so the general
 * model behaves like an agricultural expert via retrieval, not training.
 *
 * Read-only: gated by `assertCanRead`. Retrieval runs under
 * `runInTenantContext` (inside `retrieve`), so RLS isolates the tenant's
 * private chunks while still exposing the GLOBAL catalog.
 */
import { completeWithRouting } from '@/app-layer/ai/routing';
import type { AiCompleteOptions } from '@/app-layer/ai/provider/types';
import { retrieve, type RetrievalBranch, type RetrieveOptions, type RetrievedChunk } from '@/app-layer/ai/rag/retrieve';
import { buildContext, isNoSourcesAnswer, NO_SOURCES_ANSWER, withoutTrailingRefusal } from '@/app-layer/ai/rag/build-context';
import { assertCanRead } from '../policies/common';
import type { RequestContext } from '../types';

export interface AskKnowledgeBaseOptions {
    /** Include the GLOBAL (NULL-tenant) licensed catalog. Default true. */
    includeGlobal?: boolean;
    /** Include the farm's OWN articles — see `retrieve()`. Default true. */
    includeOwn?: boolean;
    /** Max sources to ground on. Default uses retrieve()'s default. */
    topK?: number;
    /** Preferred language for ranking — see `retrieve()`'s doc comment.
     *  Omit for the Bulgarian-first product default; pass `null` to rank
     *  every language equally. */
    language?: string | null;
    /**
     * MEASUREMENT ONLY: forwarded to `retrieve()`'s `keywordPrefixLength`
     * seam so the answer-grading eval can grade answers at another keyword
     * prefix. No product caller passes it; absent, retrieve() is called with
     * exactly the options production uses.
     */
    keywordPrefixLength?: number | null;
    /**
     * MEASUREMENT ONLY: the answer-grading eval's view of one answer. While it
     * is set the response cache is neither read nor written, because a cached
     * answer graded again is the same sample twice. No product caller passes it.
     */
    measure?: {
        /** Retrieval arms that no product caller can choose — see `RetrieveOptions`. */
        retrieve?: Pick<RetrieveOptions, 'applicability' | 'languageBonus'>;
        /** Which branches retrieval ran — see `retrieve()`'s `onBranch`. */
        onBranch: (branch: RetrievalBranch) => void;
        /** Which model answered. Not called when there was nothing to ask it. */
        onAnswered: NonNullable<AiCompleteOptions['onAnswered']>;
    };
}

export interface AskKnowledgeBaseResult {
    answer: string;
    /**
     * The sources the answer was grounded in. Empty when none were retrieved,
     * AND when the model read what was retrieved and answered that it does not
     * hold the answer: a passage that answered nothing is not a source.
     */
    sources: RetrievedChunk[];
    /**
     * Set only in the second case above, so an audit can tell "nothing was
     * found" from "what was found did not answer the question".
     */
    notInSources?: true;
    /**
     * How the sources were searched for: `hybrid` by meaning and by words,
     * `keyword` by the question's words alone (no embedding service, or the
     * operator's rollback flag). A keyword search can miss a passage worded
     * differently, so the farmer is told.
     */
    searchMode?: RetrievalBranch;
}

/**
 * Ask the knowledge base a question and get a grounded, cited answer.
 * When retrieval finds nothing, returns the fixed "not in my sources"
 * answer WITHOUT calling the model (no point asking with no context).
 *
 * With vectors on, retrieval always finds SOMETHING: the nearest passages,
 * however far. So the model's own refusal is the usual "not in my sources",
 * and it is returned with NO sources, exactly like an empty retrieval.
 * Returned beside the passages it had just rejected, it read as a cited answer
 * and kept the safety guard's fallback from ever being reached.
 */
export async function askKnowledgeBase(
    ctx: RequestContext,
    query: string,
    opts: AskKnowledgeBaseOptions = {},
): Promise<AskKnowledgeBaseResult> {
    assertCanRead(ctx);

    let searchMode: RetrievalBranch | undefined;
    const sources = await retrieve(ctx, {
        query,
        includeGlobal: opts.includeGlobal,
        includeOwn: opts.includeOwn,
        topK: opts.topK,
        language: opts.language,
        ...(opts.keywordPrefixLength === undefined ? {} : { keywordPrefixLength: opts.keywordPrefixLength }),
        ...(opts.measure?.retrieve ?? {}),
        onBranch: (branch) => {
            searchMode = branch;
            opts.measure?.onBranch(branch);
        },
    });

    if (sources.length === 0) {
        return { answer: NO_SOURCES_ANSWER, sources: [], searchMode };
    }

    const system = buildContext(sources, query);

    // #1345 — and this one is a COMPLETION bypass, not an embedding one.
    //
    // The issue's table listed this file under embeddings; it is not. It calls
    // `getAiProvider().complete()` directly and never reaches
    // `completeWithRouting`, which is where `assertAiBudget` lives. So this
    // was the only path in the codebase spending COMPLETION tokens with no
    // budget check at all — the expensive kind, and closer to an open tap than
    // the embedding gaps the issue was filed about.
    //
    // `retrieve` above has its own gate, so a refusal normally fires there
    // first; this is not redundant, because `sources.length === 0` returns
    // early and a caller reaching here has already paid for the retrieval.
    // More to the point, the two are independently reachable and a gate that
    // only works because another one ran first is not a gate.
    //
    // NOTE for a follow-up: routing this through `completeWithRouting` would
    // be better than asserting beside it — this path also skips provider
    // failover and the usage ledger, so its tokens are spent without being
    // RECORDED, which means the monthly total this very gate reads is
    // understated by whatever RAG has consumed. Filed separately rather than
    // widened into here, because routing takes a task tier this caller has no
    // obvious value for.
    const completion = await completeWithRouting(ctx, 'rag-answer', {
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: query },
        ],
        ...(opts.measure ? { onAnswered: opts.measure.onAnswered, cacheIf: () => false } : {}),
    });

    if (isNoSourcesAnswer(completion.text)) {
        return { answer: NO_SOURCES_ANSWER, sources: [], notInSources: true, searchMode };
    }

    return { answer: withoutTrailingRefusal(completion.text), sources, searchMode };
}
