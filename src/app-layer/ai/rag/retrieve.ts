/**
 * RAG retrieval (feat/ai-rag) — HYBRID keyword + vector search over
 * KnowledgeChunk.
 *
 * Two branches, merged + deduped + ranked:
 *   (a) KEYWORD — the question's content words (`keywordTerms`, a pure
 *       module beside this one), one raw query that matches a chunk holding
 *       ANY of them (`text ILIKE '%term%'`) and ranks by how many it holds,
 *       scoped to the tenant (and optionally the GLOBAL catalog).
 *   (b) VECTOR  — embed the query, then a raw `$queryRaw` cosine-distance
 *       nearest-neighbour scan (`embedding <=> ${literal}::vector`).
 *
 * The keyword branch matched the WHOLE question as one substring until
 * 2026-12-18 (owner decision), which no natural question is: keyword-only
 * recall@5 over the 44 `retrieval-recall` questions was 0.000, and that
 * branch is the only result whenever the embedding call fails. It is
 * tokenised now, and RANKED IN THE DATABASE (`ORDER BY` the match count):
 * a bounded `take` over an unordered OR would keep whichever rows Postgres
 * met first, so on a corpus where a common word matches hundreds of chunks
 * the best match could be cut before it was ever scored.
 *
 * Tenant isolation: the whole call runs inside `runInTenantContext`, so
 * RLS scopes every read. We ALSO filter `tenantId` in the app query
 * (defence-in-depth + satisfies the query-shape / tenant-isolation
 * structural guards). `includeGlobal` widens the read to the NULL-tenant
 * GLOBAL catalog, which RLS permits for every tenant.
 *
 * Prisma `in` cannot carry NULL, so the GLOBAL-or-own filter is an OR:
 *   { OR: [{ tenantId: ctx.tenantId }, { tenantId: null }] }
 *
 * Embedding provider: this MUST call `getEmbeddingProvider()`, never
 * `getAiProvider()` (fix/rag-embedding-provider-split) — the completion
 * backend (AI_BACKEND, which may be 'claude' — Anthropic has no
 * embeddings endpoint) is orthogonal to which backend serves
 * embeddings. When the embedding call fails (unconfigured/unreachable
 * backend, e.g. the AI_BASE_URL default with nothing listening), we
 * degrade to the KEYWORD branch alone rather than throwing — a
 * lexical-only answer beats a 500, and `safety/advisor.ts` already
 * refuses on empty retrieval, so the degraded path stays safe.
 *
 * When NO embedding backend is configured at all (production with
 * `AI_EMBED_BASE_URL` unset and `AI_BASE_URL` at its default:
 * `embeddingBackendConfigured()`), the call is not attempted: it could only
 * fail, and it cost every question about 1.3 s and a WARN blaming a backend
 * nobody had configured (owner decision 2026-12-18). Retrieval then runs the
 * keyword branch alone, and says so once per process.
 *
 * That degradation is scoped to PROVIDER failures and nothing else. A
 * refusal we raise ourselves — the AI spend gate below — PROPAGATES
 * (#2666), because the farm needs to be told it is over its ceiling
 * rather than handed quietly worse answers under a log line blaming an
 * embedding backend that is working. See the catch for the mechanism.
 *
 * A chunk can have no vector yet: an article published a moment ago, one whose
 * embedding failed or was refused, every farm chunk after a model switch. A
 * keyword-only hit scores at most 0.35 and a vector hit always scores higher,
 * so once `topK` others have vectors such a chunk could never be returned,
 * however well it matched. A few places are therefore RESERVED for the
 * strongest of them (`withReservedUnembedded`). When every chunk has a vector
 * nothing qualifies and the ranking is exactly what it was.
 *
 * Applicability (`applicability.ts`): a question that names a crop, an oblast
 * or a BBCH stage is searched without the passages tagged only for others, in
 * both branches and before the cut to `topK`.
 *
 * Language-aware ranking (S7, KB agronomy structure PR): the product is
 * Bulgarian-first, so a chunk whose stamped `language` matches the
 * caller's preferred language gets a small score BONUS
 * (`LANGUAGE_MATCH_BONUS`) — a PREFERENCE, not a WHERE-clause filter.
 * Chunks in another language, or with no language stamped at all (most
 * of the GLOBAL external corpus predates this field), are never excluded
 * — only ranked lower — so a query with no same-language match still
 * returns the best available result instead of an empty array. Omitting
 * `opts.language` defaults to `'bg'` (the product default); pass
 * `language: null` to disable the preference entirely (every language
 * ranks equally).
 */
import { Prisma } from '@prisma/client';
import {
    asEmbeddingQueries,
    embeddingBackendConfigured,
    embeddingCacheIdentity,
    getEmbeddingProvider,
} from '@/app-layer/ai/provider';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { toVectorLiteral } from '@/lib/db/embeddings';
import { getCachedEmbedding, setCachedEmbedding } from '@/lib/cache/ai-cache';
import { logger } from '@/lib/observability/logger';
import type { RequestContext } from '@/app-layer/types';
import { assertAiSpendAllowed } from '@/app-layer/ai/budget';
import { isAppError } from '@/lib/errors/types';
import type { KnowledgeChunkSourceType } from '@prisma/client';
import { keywordTerms } from '@/app-layer/ai/rag/keyword-terms';
import {
    cropsNamedIn,
    oblastsNamedIn,
    readCropTag,
    regionTagApplies,
    stagesNamedIn,
} from '@/app-layer/ai/rag/applicability';
import { flagsForcedOff, isFeatureEnabled } from '@/lib/feature-flags';
import { recordEmbeddingFallback } from '@/lib/observability/ai-metrics';

export interface RetrieveOptions {
    query: string;
    /** Include the GLOBAL (tenantId NULL) licensed catalog. Default true. */
    includeGlobal?: boolean;
    /**
     * Include this farm's OWN articles (`tenantId = ctx.tenantId`). Default
     * true. False when the person has not turned on «Асистентът да вижда
     * данните на стопанството»: the farm's own articles are farm data, and
     * excerpts of them would go to the AI provider with the question. Then
     * only the shared catalogue is searched.
     */
    includeOwn?: boolean;
    /**
     * Only passages about this crop, by any of its names (case-insensitive):
     * a chunk TAGGED with one of them, or one of the farm's own articles that
     * carries no crop tag and names the crop in its text or title. Applied in
     * both branches BEFORE the cut to `topK`: the vector branch always finds
     * something, so cutting first can fill every slot with another crop.
     * Absent, every passage is searched, as before.
     */
    cropNames?: readonly string[];
    /** Max chunks to return after merge + rank. Default 6. */
    topK?: number;
    /**
     * Preferred language (e.g. "bg", "en") — chunks stamped with a
     * matching `language` rank higher (see the module doc comment).
     * Omit to use the product default (`'bg'`); pass `null` to disable
     * the preference and rank every language equally.
     */
    language?: string | null;
    /**
     * MEASUREMENT ONLY — the keyword branch's prefix length, overriding
     * `TERM_PREFIX_LENGTH` (see `keyword-terms.ts`). Only the retrieval
     * recall eval passes it, to compare prefix lengths in one process; no
     * product caller does. Absent (the default), the keyword branch calls
     * `keywordTerms(query)` exactly as it did before the option existed.
     */
    keywordPrefixLength?: number | null;
    /**
     * MEASUREMENT ONLY — `false` turns the applicability filter off, so the
     * recall eval can compare the search with and without it. No product
     * caller passes it: the filter is not a preference.
     */
    applicability?: boolean;
    /**
     * MEASUREMENT ONLY — overrides `LANGUAGE_MATCH_BONUS`, so the recall eval
     * can sweep it. No product caller passes it.
     */
    languageBonus?: number;
    /**
     * MEASUREMENT ONLY — overrides `KEYWORD_SCORE`, for the same sweep. No
     * product caller passes it.
     */
    keywordWeight?: number;
    /**
     * Told once, before the search, which branches this call
     * runs: `hybrid` when it holds a query vector (embedded now or cached),
     * `keyword` when it does not. The evals report the mode from this, and
     * `askKnowledgeBase` returns it, so a farmer is told when the search ran on
     * the words of the question alone.
     */
    onBranch?: (branch: RetrievalBranch) => void;
}

/** What one `retrieve()` call searched with — see `RetrieveOptions.onBranch`. */
export type RetrievalBranch = 'hybrid' | 'keyword';

export interface RetrievedChunk {
    id: string;
    source: string;
    sourceType: KnowledgeChunkSourceType;
    text: string;
    /** The chunk's stamped language ("bg" / "en" / …), or null when not
     *  stamped (most of the GLOBAL external corpus predates this field). */
    language: string | null;
    /** Higher is better. Vector hits carry cosine similarity; a keyword-only
     *  hit scores up to `KEYWORD_SCORE`, in proportion to the share of the
     *  question's terms it holds. */
    score: number;
}

const DEFAULT_TOP_K = 6;
/**
 * Score of a keyword hit holding EVERY term of the question (no vector
 * similarity available); a hit holding some of them scores that share of it.
 * The same amount bumps a vector hit the keyword branch also found.
 *
 * 0.05 since 2026-12-28 (#4039). It was 0.2, set by hand before e5, whose
 * similarities lie so close together that the words outweighed the meaning.
 * Chosen on the 44 reviewed questions and confirmed on the other 80: the right
 * passage first in 68 of them, against 65. A sign and no proof (95% interval
 * -0.01 to 0.10); it was in the first three either way.
 */
const KEYWORD_SCORE = 0.05;
/**
 * Keyword candidates read per call, as a multiple of `topK`. The database
 * already returns them best-first; the extra rows let the language bonus
 * reorder near ties in memory. Bounded by `topK`'s own ceiling (50).
 */
const KEYWORD_OVERFETCH = 4;
/**
 * Places kept for chunks that have no vector yet: a third of the answer's
 * chunks, at most two. So 2 of the usual 6, 1 of a briefing's 3, none of a
 * `topK` under 3, where one place is too much of the answer.
 */
const MAX_RESERVED_UNEMBEDDED = 2;
/** The share of the question's words such a chunk must hold to claim a place. */
const MIN_RESERVED_TERM_SHARE = 0.5;
/** Bulgarian-first product default — see the module doc comment. */
const DEFAULT_LANGUAGE = 'bg';
/**
 * Score bonus for a chunk whose stamped language matches the preferred
 * one: prefer, don't exclude. It decides the order whenever two passages'
 * similarities differ by less than it, so an authoritative passage in another
 * language stands above a Bulgarian one only when it is nearer by more than
 * 0.15 (`rag-applicability.test.ts` holds that line). e5 similarities sit in a
 * narrow band, so the bonus decides nearly always. Swept from 0 to 0.15 on
 * 2026-12-28 (#4039): not one of the 144 questions changed, so it stayed.
 */
const LANGUAGE_MATCH_BONUS = 0.15;

/**
 * How long a question waits for its query embedding before it is answered
 * from the keyword branch alone. The embedding server is a container on the
 * same host (self-hosted e5 in TEI, owner ruling 2026-12-21), where one short
 * query embeds in well under a second; a hung or restarting server must not
 * hold every advisor question for the SDK default of 10 minutes and 2 retries.
 * A timeout lands in the catch below, like any other embedding failure.
 */
export const QUERY_EMBED_TIMEOUT_MS = 3_000;

/**
 * Whether this process has already said that retrieval runs keyword-only for
 * want of an embedding backend. Once per process is enough: the reason does
 * not change while the process runs, and a line per question is the noise the
 * skip exists to remove.
 */
let embeddingsNotConfiguredNoted = false;

function noteEmbeddingsNotConfigured(): void {
    if (embeddingsNotConfiguredNoted) return;
    embeddingsNotConfiguredNoted = true;
    logger.info('rag retrieve: embeddings not configured, keyword-only search', {
        component: 'rag',
    });
}

/** Test seam: forget that the line was written. */
export function resetEmbeddingsNotConfiguredNoteForTests(): void {
    embeddingsNotConfiguredNoted = false;
    keywordOnlyFlagNoted = false;
}

/**
 * The runtime rollback for the vector branch (A5, owner decision 2026-12-22):
 * while `ai.keyword-only-retrieval` is ON, a configured embedding backend is
 * left alone and every question is answered from the keyword branch, exactly
 * as with no backend configured. Turning vectors off used to mean editing the
 * env file and recreating the containers; the flag does it within the flag
 * cache's 30 seconds.
 *
 * Resolved with NO user: this is a deployment-wide switch, so a row with
 * cohorts reads as off (vectors stay on), and no per-question cohort query is
 * paid. A lookup that fails reads as off too, so a broken flag table never
 * silently changes how every question is ranked. The recall eval asks the
 * same function, so it labels the branch `retrieve()` really runs.
 *
 * `FEATURE_FLAGS_FORCE_OFF=1` reads as ON here. Every flag resolves to off
 * under the kill switch, and this one is inverted: read plainly, the switch
 * would turn a rolled-back vector branch back on in the middle of an incident.
 * The kill switch selects the simpler path, so with it set every answer is
 * keyword-only, whatever it was set for.
 */
export const KEYWORD_ONLY_RETRIEVAL_FLAG = 'ai.keyword-only-retrieval';

let keywordOnlyFlagNoted = false;

export async function keywordOnlyFlagOn(): Promise<boolean> {
    if (flagsForcedOff()) return true;
    try {
        return await isFeatureEnabled(KEYWORD_ONLY_RETRIEVAL_FLAG, null);
    } catch (err) {
        logger.warn('rag retrieve: keyword-only flag unreadable, vectors stay on', {
            component: 'rag',
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    }
}

function noteKeywordOnlyFlag(): void {
    if (keywordOnlyFlagNoted) return;
    keywordOnlyFlagNoted = true;
    logger.info('rag retrieve: keyword-only flag on, vector branch skipped', {
        component: 'rag',
        flag: KEYWORD_ONLY_RETRIEVAL_FLAG,
    });
}

/** The crop condition, as an `AND …` clause; empty when no crop was named. */
function cropFilter(cropNames: readonly string[] | undefined, tenantId: string): Prisma.Sql {
    // Each name as given AND lower-cased: whether `ILIKE` folds Cyrillic case
    // depends on the database's locale.
    const names = [
        ...new Set((cropNames ?? []).map((n) => n.trim()).filter(Boolean).flatMap((n) => [n, n.toLowerCase()])),
    ];
    if (names.length === 0) return Prisma.empty;
    return Prisma.sql`AND (
              EXISTS (
                  SELECT 1 FROM unnest("cropTags") AS "tag"
                  WHERE ${Prisma.join(names.map((n) => Prisma.sql`btrim("tag") ILIKE ${likeLiteral(n)}`), ' OR ')}
              )
              OR (
                  "tenantId" = ${tenantId}
                  AND COALESCE(cardinality("cropTags"), 0) = 0
                  AND (${Prisma.join(
                      names.map((n) => Prisma.sql`("text" ILIKE ${`%${likeLiteral(n)}%`} OR "source" ILIKE ${`%${likeLiteral(n)}%`})`),
                      ' OR ',
                  )})
              )
          )`;
}

/**
 * Only passages that may be cited at all: shared corpus text and knowledge
 * articles, never another kind of farm row, and an article's text only while
 * the article is published. The chunks follow the article in its own
 * transaction (`syncArticleChunks`); this second check is for a row that got
 * past it, because withdrawn guidance must not be cited.
 */
const CITABLE_SQL = Prisma.sql`"sourceType" IN ('KB', 'EXTERNAL')
              AND ("articleId" IS NULL OR EXISTS (
                  SELECT 1 FROM "KnowledgeArticle" AS "article"
                  WHERE "article"."id" = "KnowledgeChunk"."articleId"
                    AND "article"."status" = 'PUBLISHED'
                    AND "article"."deletedAt" IS NULL
              ))`;

/**
 * What the question says plainly it is about, as `AND …` clauses: a passage
 * tagged only for another crop, another oblast, or a growth stage outside the
 * one asked cannot ground the answer. An untagged passage applies to
 * everything, and a question that names none of these narrows nothing.
 *
 * The tags are read first and matched in code (`applicability.ts`), so one
 * recogniser reads the question and the tag, whatever the database's locale.
 */
async function applicabilityFilter(
    db: PrismaTx,
    question: string,
    tenantSql: Prisma.Sql,
    cropNamed: boolean,
): Promise<Prisma.Sql> {
    const clauses: Prisma.Sql[] = [];
    const tagsIn = async (column: Prisma.Sql) =>
        (
            await db.$queryRaw<Array<{ tag: string }>>(Prisma.sql`
            SELECT DISTINCT "tag" FROM "KnowledgeChunk", unnest(${column}) AS "tag" WHERE ${tenantSql}
        `)
        ).map((row) => row.tag);
    const taggedFor = (column: Prisma.Sql, tags: string[]) =>
        Prisma.sql`(COALESCE(cardinality(${column}), 0) = 0 OR ${column} && ${tags}::text[])`;

    // A caller that named the crop itself has a stricter filter already.
    const crops = cropNamed ? [] : cropsNamedIn(question);
    if (crops.length > 0) {
        const column = Prisma.sql`"cropTags"`;
        const tags = await tagsIn(column);
        const reading = (as: string) => tags.filter((tag) => readCropTag(tag, crops, question) === as);
        // `<@`: every tag of the passage is one that names no crop, so it is as good as untagged.
        clauses.push(
            Prisma.sql`(${taggedFor(column, reading('asked'))} OR ${column} <@ ${reading('unknown')}::text[])`,
        );
    }
    const oblasts = oblastsNamedIn(question);
    if (oblasts.length > 0) {
        const column = Prisma.sql`"regions"`;
        const tags = await tagsIn(column);
        clauses.push(taggedFor(column, tags.filter((tag) => regionTagApplies(tag, oblasts))));
    }
    const stages = stagesNamedIn(question);
    if (stages.length > 0) {
        clauses.push(
            Prisma.sql`("bbchStageMin" IS NULL OR "bbchStageMax" IS NULL OR ${Prisma.join(
                stages.map((s) => Prisma.sql`("bbchStageMin" <= ${s.max} AND "bbchStageMax" >= ${s.min})`),
                ' OR ',
            )})`,
        );
    }
    return clauses.length === 0 ? Prisma.empty : Prisma.sql`AND ${Prisma.join(clauses, ' AND ')}`;
}

/** A crop name is free text (an imported parcel's own spelling), so `%` and `_` are literal. */
function likeLiteral(value: string): string {
    return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * The best `topK` of `ranked`, with places kept for the strongest chunks that
 * have no vector yet (`eligible`, their ids). A chunk already in the top by its
 * score uses one of the kept places, and only chunks outside `eligible` give
 * theirs up, so nothing changes when `eligible` is empty.
 */
function withReservedUnembedded(
    ranked: RetrievedChunk[],
    eligible: ReadonlySet<string>,
    topK: number,
): RetrievedChunk[] {
    const places = Math.min(MAX_RESERVED_UNEMBEDDED, Math.floor(topK / 3));
    const kept = new Set(ranked.filter((c) => eligible.has(c.id)).slice(0, places).map((c) => c.id));
    const others = new Set(
        ranked.filter((c) => !kept.has(c.id)).slice(0, topK - kept.size).map((c) => c.id),
    );
    return ranked.filter((c) => kept.has(c.id) || others.has(c.id));
}

/**
 * Hybrid retrieve. Returns the top-K merged chunks, ranked by score
 * (vector similarity, with keyword-only hits floored). Bounded `take`
 * on both branches.
 */
export async function retrieve(
    ctx: RequestContext,
    opts: RetrieveOptions,
): Promise<RetrievedChunk[]> {
    const query = opts.query.trim();
    if (query.length === 0) return [];

    const includeGlobal = opts.includeGlobal !== false;
    const includeOwn = opts.includeOwn !== false;
    // Nothing to search — and never an unscoped read.
    if (!includeGlobal && !includeOwn) return [];
    const topK = Math.max(1, Math.min(opts.topK ?? DEFAULT_TOP_K, 50));
    // Fetch a wider vector candidate set so the merge has material to rank,
    // then trim to topK. (The keyword branch reads `KEYWORD_OVERFETCH`.)
    const branchTake = topK * 2;
    // `undefined` → Bulgarian-first default; explicit `null` → no
    // preference (every language ranks equally).
    const preferredLanguage = opts.language === null ? null : (opts.language ?? DEFAULT_LANGUAGE);
    const matchBonus = opts.languageBonus ?? LANGUAGE_MATCH_BONUS;
    const languageBonus = (chunkLanguage: string | null | undefined): number => {
        if (!preferredLanguage || !chunkLanguage) return 0;
        return chunkLanguage.toLowerCase() === preferredLanguage.toLowerCase() ? matchBonus : 0;
    };

    // Embed the query up front (one call) for the vector branch. Repeated
    // identical queries are served from the Redis embedding cache (long
    // TTL — embeddings are deterministic). Graceful when Redis is absent.
    // If the embedding provider itself is unavailable (unconfigured /
    // unreachable backend), degrade to the keyword branch alone instead
    // of throwing — see the module doc comment above.
    // The cache key is the whole embedding identity (backend, model, requested
    // width, query prefix), not the model name: a vector cached under one
    // backend must never be served while another is configured.
    let queryVector: number[] | null = null;
    if (!embeddingBackendConfigured()) {
        // No embedding backend is configured (owner decision 2026-12-18):
        // the call could only fail, so it is not attempted — no cache read,
        // no spend check, no per-question WARN. Said once per process.
        noteEmbeddingsNotConfigured();
    } else if (await keywordOnlyFlagOn()) {
        // The operator's runtime rollback (see `KEYWORD_ONLY_RETRIEVAL_FLAG`):
        // no cache read, no spend check, no embed call.
        noteKeywordOnlyFlag();
    } else {
        try {
            const cacheIdentity = embeddingCacheIdentity();
            queryVector = await getCachedEmbedding(cacheIdentity, query);
            if (!queryVector) {
                // #1345 — every vector-mode retrieval embeds the query, so this
                // is per-SEARCH spend. Gated here rather than in the caller
                // because `retrieve` is reached from both `askKnowledgeBase` and
                // directly.
                await assertAiSpendAllowed(ctx);
                // The QUERY side of the prefix rule (AI_EMBED_QUERY_PREFIX; e5
                // expects `query: `) — applied here and nowhere else.
                const [embedding] = await getEmbeddingProvider().embed({
                    texts: asEmbeddingQueries([query]),
                    timeoutMs: QUERY_EMBED_TIMEOUT_MS,
                });
                queryVector = embedding.vector;
                await setCachedEmbedding(cacheIdentity, query, queryVector);
            }
        } catch (err) {
            /*
             * A refusal from `assertAiSpendAllowed` is OUR POLICY, not a provider
             * outage, and must NOT be swallowed here (#2666).
             *
             * This handler exists for an unconfigured or unreachable embedding
             * backend, where degrading to the keyword branch is strictly better
             * than failing the search. A budget refusal is a different fact with a
             * different remedy, and swallowing it costs twice: the farm gets
             * quietly worse answers instead of being told it is over its ceiling,
             * and the log line sends an operator to debug an embedding backend
             * that is working fine.
             *
             * `isAppError` is the whole distinction and it needs nothing
             * maintained: `AppError` and `AiProviderError` both extend `Error`
             * SEPARATELY — disjoint hierarchies — so every coded refusal we raise
             * (`AI_BUDGET_EXCEEDED`, the farm-verification gate) is an `AppError`,
             * while an unconfigured provider, an unreachable backend and a Redis
             * failure are not. A new budget code is therefore covered the day it
             * is added, which a list of codes would not be.
             *
             * Same reasoning as #2655: one failure shape for two causes reports
             * the wrong cause with full confidence.
             */
            if (isAppError(err)) throw err;
            logger.warn('rag retrieve: embedding provider unavailable, degrading to keyword-only search', {
                component: 'rag',
                tenantId: ctx.tenantId,
                error: err instanceof Error ? err.message : String(err),
            });
            recordEmbeddingFallback();
            queryVector = null;
        }
    }
    const queryLiteral = queryVector ? toVectorLiteral(queryVector) : null;
    opts.onBranch?.(queryLiteral ? 'hybrid' : 'keyword');

    return runInTenantContext(ctx, async (db) => {
        // Defence-in-depth tenant filter (RLS already scopes; we restate it),
        // inlined in both branches' raw SQL for index use.
        const tenantSql = !includeOwn
            ? Prisma.sql`"tenantId" IS NULL`
            : includeGlobal
              ? Prisma.sql`("tenantId" = ${ctx.tenantId} OR "tenantId" IS NULL)`
              : Prisma.sql`"tenantId" = ${ctx.tenantId}`;
        const cropSql = cropFilter(opts.cropNames, ctx.tenantId);
        const appliesSql =
            opts.applicability === false
                ? Prisma.empty
                : await applicabilityFilter(db, query, tenantSql, (opts.cropNames ?? []).length > 0);

        // ── (a) Keyword branch ──
        // One ILIKE per term, at most MAX_TERMS of them; no terms (a
        // question of stop words) reads nothing rather than every row.
        // Ranked here, not in memory: see the module doc comment. Ties go to
        // the SHORTER chunk (its matches are denser), then to the id, so the
        // order is deterministic.
        // `keywordPrefixLength` is the eval's measurement seam; absent, the
        // call is the production one, unchanged.
        const terms =
            opts.keywordPrefixLength === undefined
                ? keywordTerms(query)
                : keywordTerms(query, { prefixLength: opts.keywordPrefixLength });
        const keywordHits =
            terms.length === 0
                ? []
                : await db.$queryRaw<
                      Array<{
                          id: string;
                          source: string;
                          sourceType: KnowledgeChunkSourceType;
                          text: string;
                          language: string | null;
                          embedded: boolean;
                          hits: number;
                      }>
                  >(Prisma.sql`
            SELECT "id", "source", "sourceType", "text", "language",
                   ("embedding" IS NOT NULL) AS "embedded",
                   (${Prisma.join(
                       terms.map((t) => Prisma.sql`("text" ILIKE ${`%${t}%`})::int`),
                       ' + ',
                   )})::int AS "hits"
            FROM "KnowledgeChunk"
            WHERE ${tenantSql}
              AND ${CITABLE_SQL}
              ${cropSql}
              ${appliesSql}
              AND (${Prisma.join(
                  terms.map((t) => Prisma.sql`"text" ILIKE ${`%${t}%`}`),
                  ' OR ',
              )})
            ORDER BY "hits" DESC, length("text") ASC, "id" ASC
            LIMIT ${topK * KEYWORD_OVERFETCH}
        `);

        // ── (b) Vector branch ──
        // Raw cosine-distance NN scan — the `embedding` column is
        // Unsupported in Prisma so it can only be queried via raw SQL.
        // Skipped entirely when the embedding provider degraded above
        // (queryLiteral === null) — the keyword branch alone still runs.
        const vectorHits = queryLiteral
            ? await db.$queryRaw<
                  Array<{
                      id: string;
                      source: string;
                      sourceType: KnowledgeChunkSourceType;
                      text: string;
                      language: string | null;
                      similarity: number;
                  }>
              >(Prisma.sql`
            SELECT "id", "source", "sourceType", "text", "language",
                   (1 - ("embedding" <=> ${queryLiteral}::vector)) AS "similarity"
            FROM "KnowledgeChunk"
            WHERE ${tenantSql}
              AND ${CITABLE_SQL}
              ${cropSql}
              ${appliesSql}
              AND "embedding" IS NOT NULL
            ORDER BY "embedding" <=> ${queryLiteral}::vector ASC
            LIMIT ${branchTake}
        `)
            : [];

        // ── Merge + dedupe by id + rank ──
        const byId = new Map<string, RetrievedChunk>();
        for (const v of vectorHits) {
            byId.set(v.id, {
                id: v.id,
                source: v.source,
                sourceType: v.sourceType,
                text: v.text,
                language: v.language ?? null,
                score: Number(v.similarity) + languageBonus(v.language),
            });
        }
        for (const k of keywordHits) {
            // The share of the question's terms this chunk holds (0..1].
            const keywordScore = ((opts.keywordWeight ?? KEYWORD_SCORE) * Number(k.hits)) / terms.length;
            const existing = byId.get(k.id);
            if (existing) {
                // Already a vector hit — keyword corroboration bumps it.
                existing.score += keywordScore;
            } else {
                byId.set(k.id, {
                    id: k.id,
                    source: k.source,
                    sourceType: k.sourceType,
                    text: k.text,
                    language: k.language ?? null,
                    score: keywordScore + languageBonus(k.language),
                });
            }
        }

        const ranked = [...byId.values()].sort((a, b) => b.score - a.score);
        // Keyword-only answers rank every chunk alike, so nothing needs a
        // reserved place; `=== false` because only a chunk KNOWN to have no
        // vector may take one.
        const unembedded = new Set(
            queryLiteral
                ? keywordHits
                      .filter((k) => k.embedded === false && Number(k.hits) / terms.length >= MIN_RESERVED_TERM_SHARE)
                      .map((k) => k.id)
                : [],
        );
        return withReservedUnembedded(ranked, unembedded, topK);
    });
}
