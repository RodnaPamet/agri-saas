/**
 * RAG embed-chunks job (feat/ai-rag).
 *
 * Embeds tenant-scoped `KnowledgeChunk` rows whose `embedding` is still
 * NULL: load a bounded batch of un-embedded chunks, call
 * `getEmbeddingProvider().embed()` on their text, and write the vectors
 * back via raw `$executeRaw` (the `embedding` column is a Prisma
 * `Unsupported("vector(768)")`, so it can only be written through raw
 * SQL — see src/lib/db/embeddings.ts).
 *
 * Uses `getEmbeddingProvider()`, NOT `getAiProvider()`
 * (fix/rag-embedding-provider-split) — ingestion has the same "the
 * completion backend may be Claude, which has no embeddings endpoint"
 * hazard as retrieval, so it resolves the embedding backend
 * independently too. Unlike retrieval, this job does NOT degrade —
 * a failed embed throws so the BullMQ job fails loudly and retries,
 * rather than silently leaving chunks permanently un-embedded.
 *
 * NO DATABASE TRANSACTION IS OPEN WHILE THE EMBEDDER WORKS (review finding,
 * 2026-12-24). The whole run used to sit inside one `runInTenantContext`,
 * whose interactive transaction Prisma closes after 5 s. The self-hosted
 * embedder has one CPU and takes about 1.5 s a passage, so an article of more
 * than a page always outlasted it: the first UPDATE failed, everything rolled
 * back, and every retry picked the same oldest rows and failed the same way.
 * Now: one short transaction reads the candidates, the embed calls run with
 * nothing open, and each slice of at most `EMBED_BATCH_MAX` is written in a
 * short transaction of its own, so a later failure keeps the earlier slices.
 *
 * Between the read and the write the chunk may have been replaced (a
 * republish deletes and re-inserts) or embedded by another run, so the write
 * names the text it embedded and touches only a row still without a vector.
 *
 * Tenant isolation: every read and write runs inside `runInTenantContext`,
 * so RLS scopes both, with an explicit `tenantId` filter beside it. The
 * GLOBAL catalog (tenantId NULL) is embedded by the ingestion script directly
 * under the superuser bypass; this job only ever embeds tenant-private chunks.
 *
 * One run reads one bounded batch (`batchSize`, default 128) and says whether
 * more is waiting (`more`). The executor enqueues the next run, so a long
 * article drains in steps rather than holding a worker slot for its whole
 * length. What a failure, a refusal or a model switch leaves behind is picked
 * up hourly by `runEmbedChunksSweep`.
 *
 * With no embedding backend configured both do nothing and say so once. That
 * is a supported state (`retrieve()` skips its call too), and the call could
 * only fail, every hour, on an install that has nothing to repair.
 */
import { asEmbeddingPassages, embeddingBackendConfigured, getEmbeddingProvider } from '@/app-layer/ai/provider';
import { EMBED_BATCH_MAX } from '@/app-layer/ai/provider/openai-compatible-provider';
import { assertAiSpendAllowed } from '@/app-layer/ai/budget';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { toVectorLiteral } from '@/lib/db/embeddings';
import { isAppError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import type { RequestContext } from '@/app-layer/types';

const DEFAULT_BATCH_SIZE = 128;

/**
 * Deadline for one slice of at most `EMBED_BATCH_MAX` passages. Generous on
 * purpose: a slice of long paragraphs takes about a minute on one CPU, longer
 * when another job shares it. Without a deadline the SDK would wait 10
 * minutes and try twice more behind a hung server.
 */
export const PASSAGE_EMBED_TIMEOUT_MS = 300_000;

export interface RunEmbedChunksResult {
    tenantId: string;
    /** Chunks that needed embedding this run (the bounded batch). */
    scanned: number;
    /** Chunks whose embedding was written. */
    embedded: number;
    /** A full batch was read and some of it was embedded: run again. */
    more: boolean;
    /** The code of the AI-spend refusal that stopped the run, if one did. */
    refused?: string;
}

/** A minimal context for the embed job — userId/requestId are synthetic. */
function jobContext(tenantId: string): RequestContext {
    return {
        userId: 'system:embed-chunks',
        tenantId,
        requestId: `embed-chunks-${tenantId}`,
        role: 'ADMIN',
        permissions: { canRead: true, canWrite: true, canAdmin: true, canAudit: false, canExport: false },
        appPermissions: undefined,
    } as unknown as RequestContext;
}

/** True, with one log line, when there is nothing to embed with. */
function nothingToEmbedWith(fields: Record<string, string>): boolean {
    if (embeddingBackendConfigured()) return false;
    logger.info('embed-chunks skipped: no embedding backend is configured', {
        component: 'embed-chunks',
        ...fields,
    });
    return true;
}

/**
 * Embed one bounded batch of the tenant's un-embedded KnowledgeChunks.
 * Idempotent — re-running picks up whatever is still NULL.
 */
export async function runEmbedChunks(opts: {
    tenantId: string;
    batchSize?: number;
}): Promise<RunEmbedChunksResult> {
    const { tenantId } = opts;
    const batchSize = Math.max(1, Math.min(opts.batchSize ?? DEFAULT_BATCH_SIZE, 512));
    const ctx = jobContext(tenantId);
    if (nothingToEmbedWith({ tenantId })) return { tenantId, scanned: 0, embedded: 0, more: false };

    // Only articles (`KB`): a farm's journal, plan and stock rows never go to an
    // embedding service, whoever wrote a chunk for them (roadmap A4.1).
    // Raw because the `embedding` column is Unsupported, so Prisma findMany
    // can't filter on its NULL-ness.
    const candidates = await runInTenantContext(ctx, (db) => db.$queryRaw<Array<{ id: string; text: string }>>`
        SELECT "id", "text"
        FROM "KnowledgeChunk"
        WHERE "tenantId" = ${tenantId}
          AND "sourceType" = 'KB'
          AND "embedding" IS NULL
        ORDER BY "createdAt" ASC, "id" ASC
        LIMIT ${batchSize}
    `);

    if (candidates.length === 0) {
        return { tenantId, scanned: 0, embedded: 0, more: false };
    }

    // #1345 — BEFORE the embed. This is the cost that scales with how much a
    // speculative signup uploads.
    try {
        await assertAiSpendAllowed(ctx);
    } catch (err) {
        // A refusal is our own policy, not a failed job: retrying it at once
        // cannot help, and the hourly sweep asks again. Anything else throws.
        if (!isAppError(err)) throw err;
        logger.warn('embed-chunks refused by the AI spend gate', {
            component: 'embed-chunks',
            tenantId,
            code: err.code,
            waiting: candidates.length,
        });
        return { tenantId, scanned: candidates.length, embedded: 0, more: false, refused: err.code };
    }

    let embedded = 0;
    for (let start = 0; start < candidates.length; start += EMBED_BATCH_MAX) {
        const slice = candidates.slice(start, start + EMBED_BATCH_MAX);
        // The PASSAGE side of the prefix rule (AI_EMBED_PASSAGE_PREFIX; e5
        // expects `passage: `). The stored text is unchanged — only what the
        // model is given carries the prefix. No transaction is open here.
        const embeddings = await getEmbeddingProvider().embed({
            texts: asEmbeddingPassages(slice.map((c) => c.text)),
            timeoutMs: PASSAGE_EMBED_TIMEOUT_MS,
        });
        const literals = embeddings.map((e) => toVectorLiteral(e.vector));

        embedded += await runInTenantContext(ctx, async (db) => {
            let written = 0;
            for (let i = 0; i < slice.length; i++) {
                written += await db.$executeRaw`
                    UPDATE "KnowledgeChunk"
                    SET "embedding" = ${literals[i]}::vector, "updatedAt" = (now() AT TIME ZONE 'UTC')
                    WHERE "id" = ${slice[i].id}
                      AND "tenantId" = ${tenantId}
                      AND "embedding" IS NULL
                      AND "text" = ${slice[i].text}
                `;
            }
            return written;
        });
    }

    logger.info('embed-chunks completed', {
        component: 'embed-chunks',
        tenantId,
        scanned: candidates.length,
        embedded,
    });

    // `embedded > 0` is what stops a chain: a run that wrote nothing would
    // read the same rows again.
    return {
        tenantId,
        scanned: candidates.length,
        embedded,
        more: candidates.length === batchSize && embedded > 0,
    };
}

// ─── The sweep ───────────────────────────────────────────────────────

/** How long one sweep keeps starting new batches. The next one is an hour later. */
const SWEEP_BUDGET_MS = 30 * 60_000;
/** Farms one sweep considers. More simply wait for the next hour. */
const SWEEP_MAX_TENANTS = 200;

export interface EmbedChunksSweepResult {
    /** Farms holding chunks without a vector. */
    tenants: number;
    embedded: number;
    /** Farms the AI spend gate refused. */
    refused: number;
    /** Farms whose run threw. */
    failed: number;
    /** Farms not reached within the budget. */
    notReached: number;
}

/**
 * Embed what the event-triggered runs left behind: a run that failed twice, a
 * farm the spend gate refused last month, or every farm chunk after the
 * operator cleared the vectors for a model switch (`embed-chunks` itself is
 * enqueued only by a publish).
 *
 * ONE job for every farm, one farm after another, rather than one job each:
 * the embedder has a single CPU, so parallel runs would only make each other
 * time out while holding every slot of the shared worker queue.
 *
 * A farm that had a vector written in the last half hour is left alone,
 * because its own chain of runs is still working through it.
 */
export async function runEmbedChunksSweep(
    opts: { now?: () => number } = {},
): Promise<EmbedChunksSweepResult> {
    if (nothingToEmbedWith({ run: 'sweep' })) {
        return { tenants: 0, embedded: 0, refused: 0, failed: 0, notReached: 0 };
    }
    const now = opts.now ?? Date.now;
    const deadline = now() + SWEEP_BUDGET_MS;

    const farms = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => db.$queryRaw<Array<{ tenantId: string }>>`
        SELECT c."tenantId"
        FROM "KnowledgeChunk" c
        JOIN "Tenant" t ON t."id" = c."tenantId" AND t."deletedAt" IS NULL
        WHERE c."sourceType" = 'KB'
        GROUP BY c."tenantId"
        HAVING bool_or(c."embedding" IS NULL)
           AND coalesce(
                 max(c."updatedAt") FILTER (WHERE c."embedding" IS NOT NULL)
                   < (now() AT TIME ZONE 'UTC') - interval '30 minutes',
                 true
               )
        ORDER BY min(c."createdAt") FILTER (WHERE c."embedding" IS NULL) ASC
        LIMIT ${SWEEP_MAX_TENANTS}
    `);

    const result: EmbedChunksSweepResult = {
        tenants: farms.length, embedded: 0, refused: 0, failed: 0, notReached: 0,
    };
    for (const { tenantId } of farms) {
        if (now() >= deadline) {
            result.notReached++;
            continue;
        }
        try {
            let run: RunEmbedChunksResult;
            do {
                run = await runEmbedChunks({ tenantId });
                result.embedded += run.embedded;
            } while (run.more && now() < deadline);
            if (run.refused) result.refused++;
        } catch (err) {
            // One farm's failure must not stop the farms after it.
            result.failed++;
            logger.warn('embed-chunks sweep: a farm failed', {
                component: 'embed-chunks',
                tenantId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    logger.info('embed_chunks_sweep.reading', { component: 'embed-chunks', ...result });
    // Every farm failed and nothing was written: the embedder is down, and the
    // job should say so rather than complete.
    if (result.failed > 0 && result.embedded === 0) {
        throw new Error(`embed-chunks sweep: ${result.failed} of ${result.tenants} farm(s) failed and none was embedded`);
    }
    return result;
}
