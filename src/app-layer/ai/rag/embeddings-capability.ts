/**
 * `capabilities.embeddings` on `/api/readyz`: is vector search working, and is
 * anything missing from it?
 *
 * Both failures are silent by design. When the embedder is down a question
 * waits up to 3 s and is answered by keyword search; when a chunk has no
 * vector it is ranked below every chunk that has one. Neither errors, and the
 * only trace was a WARN per question. Docker does not restart a container for
 * being unhealthy, so a hung embedder stayed hung.
 *
 * WATCHED, not gated, and outside `checks`/`failed` like every sibling: worse
 * ranking is not an outage.
 *
 * The state is a direct question to the embedder rather than a memory of the
 * last answer, so it is right on a quiet night too. Only the self-hosted
 * `tei` backend is asked. This endpoint is anonymous, and a hosted provider
 * must not be reachable through it; any other backend reads `unknown`.
 *
 * One reading serves 30 s, so a burst of probes costs the embedder nothing.
 *
 * The client is PASSED IN, for the reason `storage-capability.ts` records, and
 * the flag row is read through it for the same reason.
 */
import { embeddingBackendConfigured, embeddingBaseUrl, resolveEmbedBackend } from '@/app-layer/ai/provider/embedding-config';
import { flagsForcedOff } from '@/lib/feature-flags-forced-off';

export type EmbeddingsState =
    /** No embedding backend: keyword search is all there is. */
    | 'unconfigured'
    /** The rollback flag or the kill switch is on: vectors are not used. */
    | 'keyword_only'
    | 'ok'
    /** The embedder did not answer within a second. */
    | 'unreachable'
    /** Not known: a backend this endpoint does not call. */
    | 'unknown';

export interface EmbeddingsCapability {
    state: EmbeddingsState;
    /**
     * Chunks that have had no vector for over an hour, as a band: the endpoint
     * is anonymous. The hour leaves out an article still being embedded.
     * A deleted farm's chunks are not counted: nothing will embed them. A farm
     * whose AI allowance is spent IS counted, because its articles are missing
     * from vector search until the allowance renews.
     */
    missingVectors: 'none' | 'some' | 'many' | 'unknown';
}

/** The narrow surface this needs, so a double needs no cast. */
export interface EmbeddingsReader {
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

const KEYWORD_ONLY_FLAG = 'ai.keyword-only-retrieval';
const PROBE_TIMEOUT_MS = 1_000;
const CACHE_MS = 30_000;
/** From here on, `many`: more than one or two articles are affected. */
const MANY_MISSING = 100;

let cached: { at: number; value: Promise<EmbeddingsCapability> } | null = null;

/** Tests only: forget the cached reading. */
export function resetEmbeddingsCapabilityCache(): void {
    cached = null;
}

async function keywordOnly(db: EmbeddingsReader): Promise<boolean> {
    if (flagsForcedOff()) return true;
    try {
        // As `keywordOnlyFlagOn()` resolves it: no user, so a row with cohorts
        // is off, and an unreadable table leaves vectors on.
        const rows = await db.$queryRawUnsafe<Array<{ on: boolean }>>(
            `SELECT ("enabled" AND cardinality("cohorts") = 0) AS "on" FROM "FeatureFlag" WHERE "key" = $1`,
            KEYWORD_ONLY_FLAG,
        );
        return rows?.[0]?.on === true;
    } catch {
        return false;
    }
}

async function probe(): Promise<EmbeddingsState> {
    const baseURL = embeddingBaseUrl();
    if (resolveEmbedBackend(baseURL) !== 'tei') return 'unknown';
    try {
        const res = await fetch(new URL('/health', baseURL), {
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            redirect: 'manual',
        });
        return res.ok ? 'ok' : 'unreachable';
    } catch {
        return 'unreachable';
    }
}

/**
 * The farms counted are the farms `runEmbedChunksSweep` serves: a deleted one
 * keeps its chunks until it is erased, and counting them would raise the
 * backlog alert for a month with nothing to do. The same for a farm row that is
 * not an article, which is never embedded. The LEFT JOIN keeps the shared
 * passages, which belong to no farm.
 */
async function missingVectors(db: EmbeddingsReader): Promise<EmbeddingsCapability['missingVectors']> {
    try {
        const rows = await db.$queryRawUnsafe<Array<{ n: number }>>(
            `SELECT count(*)::int AS n FROM (
                SELECT 1 FROM "KnowledgeChunk" c
                  LEFT JOIN "Tenant" t ON t."id" = c."tenantId"
                 WHERE c."embedding" IS NULL
                   AND c."updatedAt" < (now() AT TIME ZONE 'UTC') - interval '1 hour'
                   AND t."deletedAt" IS NULL
                   AND (c."tenantId" IS NULL OR c."sourceType" = 'KB')
                 LIMIT ${MANY_MISSING}
             ) missing`,
        );
        const n = rows?.[0]?.n;
        if (typeof n !== 'number') return 'unknown';
        if (n === 0) return 'none';
        return n >= MANY_MISSING ? 'many' : 'some';
    } catch {
        return 'unknown';
    }
}

async function read(db: EmbeddingsReader): Promise<EmbeddingsCapability> {
    const missing = await missingVectors(db);
    if (!embeddingBackendConfigured()) return { state: 'unconfigured', missingVectors: missing };
    if (await keywordOnly(db)) return { state: 'keyword_only', missingVectors: missing };
    return { state: await probe(), missingVectors: missing };
}

export async function embeddingsCapability(
    db: EmbeddingsReader | null,
    now: number = Date.now(),
): Promise<EmbeddingsCapability> {
    if (!db) return { state: 'unknown', missingVectors: 'unknown' };
    if (!cached || now - cached.at >= CACHE_MS) cached = { at: now, value: read(db) };
    return cached.value;
}
