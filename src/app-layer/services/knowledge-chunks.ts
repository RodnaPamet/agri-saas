/**
 * The retrieval chunks of ONE knowledge article, brought in line with the
 * article as it stands now.
 *
 * Called in two places, for two reasons:
 *   - inside the transaction that publishes, archives, restores or edits the
 *     article (`usecases/knowledge.ts`), so the old text stops being citable
 *     when the change commits and not when a queued job runs. A job that was
 *     lost left withdrawn guidance in use until somebody republished.
 *   - from the `reindex-knowledge-article` job, which repairs whatever a
 *     transaction could not have seen and asks for the vectors.
 *
 * Fresh chunks have no vector until `embed-chunks` runs; until then they are
 * found by their words, which is a weaker search over the right text.
 */
import type { PrismaTx } from '@/lib/db-context';
import { chunkHtmlByParagraph } from '@/app-layer/ai/rag/chunk';

export interface ArticleChunkSync {
    action: 'indexed' | 'removed';
    chunksWritten: number;
    chunksRemoved: number;
    /** Chunks kept, vector included, with their mirrored fields rewritten. */
    chunksRetagged: number;
}

/** Remove any existing KB chunks for the article — the "not currently
 *  retrievable" terminal state (archived / draft / soft-deleted / gone). */
async function removeChunks(db: PrismaTx, tenantId: string, articleId: string): Promise<number> {
    const removed = await db.knowledgeChunk.deleteMany({
        where: { tenantId, articleId, sourceType: 'KB' },
    });
    return removed.count;
}

export async function syncArticleChunks(
    db: PrismaTx,
    tenantId: string,
    articleId: string,
): Promise<ArticleChunkSync> {
    // One writer at a time per article: a job that read the article before a
    // publish committed would otherwise write the old text back after it.
    await db.$queryRaw`
        SELECT "id" FROM "KnowledgeArticle" WHERE "id" = ${articleId} AND "tenantId" = ${tenantId} FOR UPDATE
    `;
    const article = await db.knowledgeArticle.findFirst({
        where: { id: articleId, tenantId },
        select: {
            id: true,
            title: true,
            status: true,
            deletedAt: true,
            source: true,
            language: true,
            cropTags: true,
            regions: true,
            bbchStageMin: true,
            bbchStageMax: true,
            currentVersion: { select: { contentText: true } },
        },
    });

    if (!article) {
        const chunksRemoved = await removeChunks(db, tenantId, articleId);
        return { action: 'removed' as const, chunksWritten: 0, chunksRemoved, chunksRetagged: 0 };
    }

    const contentText =
        !article.deletedAt && article.status === 'PUBLISHED'
            ? article.currentVersion?.contentText ?? null
            : null;

    if (!contentText) {
        // Covers ARCHIVED explicitly (the whole point — an archived
        // SOP must not keep being cited as current) as well as
        // DRAFT / soft-deleted / not-yet-published.
        const chunksRemoved = await removeChunks(db, tenantId, articleId);
        return { action: 'removed' as const, chunksWritten: 0, chunksRemoved, chunksRetagged: 0 };
    }

    const paragraphs = chunkHtmlByParagraph(contentText);
    const source = article.source?.trim() || `Knowledge base: ${article.title}`;

    const mirrored = {
        source,
        cropTags: article.cropTags,
        regions: article.regions,
        bbchStageMin: article.bbchStageMin,
        bbchStageMax: article.bbchStageMax,
        language: article.language,
    };

    const stored = await db.knowledgeChunk.findMany({
        where: { tenantId, articleId, sourceType: 'KB' },
        select: { text: true },
        orderBy: { chunkIndex: 'asc' },
        take: paragraphs.length + 1,
    });
    const unchanged =
        paragraphs.length > 0 &&
        stored.length === paragraphs.length &&
        stored.every((c, i) => c.text === paragraphs[i]);
    if (unchanged) {
        const { count } = await db.knowledgeChunk.updateMany({
            where: { tenantId, articleId, sourceType: 'KB' },
            data: mirrored,
        });
        return { action: 'indexed' as const, chunksWritten: 0, chunksRemoved: 0, chunksRetagged: count };
    }

    // Idempotent re-chunk: delete-then-insert inside this same
    // tenant transaction so a re-run (edited + republished content)
    // never leaves stale paragraphs alongside fresh ones.
    const chunksRemoved = await removeChunks(db, tenantId, articleId);

    if (paragraphs.length > 0) {
        await db.knowledgeChunk.createMany({
            data: paragraphs.map((text, i) => ({
                tenantId,
                articleId,
                sourceType: 'KB' as const,
                sourceRef: article.id,
                text,
                chunkIndex: i,
                ...mirrored,
            })),
        });
    }

    return { action: 'indexed' as const, chunksWritten: paragraphs.length, chunksRemoved, chunksRetagged: 0 };
}
