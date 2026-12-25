/**
 * reindex-knowledge-article job (S4/S5/S6 — KB agronomy structure PR).
 *
 * Keeps `KnowledgeChunk` in sync with a `KnowledgeArticle`'s publish
 * lifecycle. Enqueued by `publishArticle` / `archiveArticle` /
 * `unarchiveArticle` and by a metadata edit that changes a field mirrored
 * onto the chunks (see `usecases/knowledge.ts`) — never scheduled, it
 * is purely event-triggered, same shape as `soil-fetch` (and the retired `classify-photo`).
 *
 * Those usecases have already done the same work inside their own transaction
 * (`services/knowledge-chunks.ts`), so losing this job leaves no old text in
 * use. It still runs, to ask for the vectors and as a repair.
 *
 * A single decision point, made from the article's CURRENT state at the
 * time the job runs (not the transition that triggered it):
 *   - status === 'PUBLISHED' and has a current version with content →
 *     paragraph-chunk the content (`chunkHtmlByParagraph`), stamp
 *     crop/BBCH/region/language/source onto each chunk, and REPLACE the
 *     article's existing KB chunk set.
 *   - anything else (ARCHIVED, DRAFT, soft-deleted, missing content) →
 *     REMOVE any existing KB chunks for the article. This is what makes
 *     archive mean something: an archived SOP must never keep being
 *     retrieved as the current procedure.
 *
 * Idempotent by construction: replace = delete-then-insert inside the
 * same tenant transaction, so re-running for one article (e.g. two
 * publishes of the same content) never duplicates chunks.
 *
 * When the paragraphs are the ones already stored, only the mirrored fields
 * (source, language, crops, regions, BBCH) are rewritten. A metadata edit
 * enqueues this job too, and replacing the rows would throw away vectors
 * that are still right: the text decides the vector, not the tags.
 *
 * After a successful (re)index, fire-and-forget enqueues `embed-chunks`
 * for the tenant so the freshly-written NULL-embedding rows get vectors
 * at once. A failed enqueue only logs; it never fails the reindex (the
 * hourly `embed-chunks-sweep` picks up the backlog).
 */
import { withTenantDb } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { syncArticleChunks, type ArticleChunkSync } from '@/app-layer/services/knowledge-chunks';
import { enqueue } from './queue';
import { logger } from '@/lib/observability/logger';

export interface RunReindexKnowledgeArticleResult extends ArticleChunkSync {
    tenantId: string;
    articleId: string;
}

export async function runReindexKnowledgeArticle(opts: {
    tenantId: string;
    articleId: string;
}): Promise<RunReindexKnowledgeArticleResult> {
    // `withTenantDb`, not a context with an invented user id: the chunk writes
    // are audited, `AuditLog.userId` is a foreign key to a real user, and an id
    // that names nobody lost every one of those rows. A job has no person, so
    // the rows carry none.
    const result = await withTenantDb(opts.tenantId, (db) => syncArticleChunks(db, opts.tenantId, opts.articleId));

    // Asked even when only tags changed: a chunk whose earlier embedding failed
    // is still waiting, and a run with nothing to do costs one query.
    if (result.action === 'indexed' && result.chunksWritten + result.chunksRetagged > 0) {
        try {
            await enqueue('embed-chunks', { tenantId: opts.tenantId });
        } catch (err) {
            logger.warn('reindex-knowledge-article: embed-chunks enqueue failed', {
                component: 'reindex-knowledge-article',
                tenantId: opts.tenantId,
                articleId: opts.articleId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    logger.info('reindex-knowledge-article completed', {
        component: 'reindex-knowledge-article',
        tenantId: opts.tenantId,
        articleId: opts.articleId,
        action: result.action,
        chunksWritten: result.chunksWritten,
        chunksRemoved: result.chunksRemoved,
        chunksRetagged: result.chunksRetagged,
    });

    return { tenantId: opts.tenantId, articleId: opts.articleId, ...result };
}

/** Articles one repair run handles. More wait for the next hour. */
const RESYNC_MAX_ARTICLES = 100;

export interface KnowledgeResyncResult {
    /** Published articles whose passages did not hold their text. */
    articles: number;
    failed: number;
}

/**
 * Write again the passages of published articles that lost text, or never had
 * passages. Runs at the start of the hourly `embed-chunks-sweep`, which then
 * embeds what this wrote; it needs no embedding backend itself.
 *
 * Two kinds are found, and neither is found again once written:
 *   - an article with no passage at all: the demo guides were inserted without
 *     any until 2026-12-25, so no question could find them;
 *   - an article with a passage of exactly 4000 characters, which is where the
 *     old code cut a block and threw the rest away (`MAX_CHUNK_CHARS` is one
 *     less, so a passage written today is never that long).
 */
export async function runKnowledgeResync(): Promise<KnowledgeResyncResult> {
    const articles = await runWithoutRls({ reason: 'cross-tenant-sweep' }, (db) => db.$queryRaw<
        Array<{ id: string; tenantId: string }>
    >`
        SELECT a."id", a."tenantId"
        FROM "KnowledgeArticle" a
        JOIN "Tenant" t ON t."id" = a."tenantId" AND t."deletedAt" IS NULL
        JOIN "KnowledgeArticleVersion" v ON v."id" = a."currentVersionId"
        WHERE a."status" = 'PUBLISHED'
          AND a."deletedAt" IS NULL
          AND (
            EXISTS (
                SELECT 1 FROM "KnowledgeChunk" c
                WHERE c."tenantId" = a."tenantId" AND c."articleId" = a."id"
                  AND c."sourceType" = 'KB' AND char_length(c."text") = 4000
            )
            OR (
                NOT EXISTS (
                    SELECT 1 FROM "KnowledgeChunk" c
                    WHERE c."tenantId" = a."tenantId" AND c."articleId" = a."id" AND c."sourceType" = 'KB'
                )
                -- An article of tags and spaces has no passage to write.
                AND regexp_replace(v."contentText", '</?[a-zA-Z][^<>]*>|\\s|\\u00A0', '', 'g') <> ''
            )
          )
        ORDER BY a."id" ASC
        LIMIT ${RESYNC_MAX_ARTICLES}
    `);

    const result: KnowledgeResyncResult = { articles: articles.length, failed: 0 };
    for (const { id, tenantId } of articles) {
        try {
            await withTenantDb(tenantId, (db) => syncArticleChunks(db, tenantId, id));
        } catch (err) {
            // One article's failure must not stop the ones after it, nor the sweep.
            result.failed++;
            logger.warn('knowledge resync: an article failed', {
                component: 'reindex-knowledge-article',
                tenantId,
                articleId: id,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    if (articles.length > 0) {
        logger.info('knowledge_resync.reading', { component: 'reindex-knowledge-article', ...result });
    }
    return result;
}
