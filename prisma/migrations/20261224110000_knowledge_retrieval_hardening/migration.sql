-- Knowledge retrieval hardening (2026-12-24). Three independent steps; none
-- removes a column or a table, and the previous image runs unchanged on the
-- result. See docs/implementation-notes/2026-12-24-retrieval-and-embeddings.md.

-- 1. The vector index goes; search is exact.
--
-- KnowledgeChunk_embedding_ivfflat was created in the same migration as the
-- empty table, so its 100 centroids were trained on nothing, and a query reads
-- one list of the hundred (ivfflat.probes = 1) before the tenant filter is
-- applied. While the table is small the planner ignores it. As farms publish
-- articles it starts to be chosen, and a question then silently loses passages.
-- An exact scan is right at this size. Add an index back only with a measured
-- exact-versus-index comparison on trained data.
DROP INDEX IF EXISTS "KnowledgeChunk_embedding_ivfflat";

-- 2. One shared passage, one row.
--
-- The corpus seed checked what existed, spent seconds embedding, then inserted,
-- so two runs at once stored every passage twice and each copy took a place in
-- an answer. Any copies are removed first (an embedded one is kept over one
-- without a vector), or the index could not be created.
DELETE FROM "KnowledgeChunk" d
USING (
    SELECT "id",
           row_number() OVER (
               PARTITION BY "source", "sourceRef", "chunkIndex"
               ORDER BY ("embedding" IS NULL), "createdAt", "id"
           ) AS copy
    FROM "KnowledgeChunk"
    WHERE "tenantId" IS NULL AND "sourceType" = 'EXTERNAL' AND "sourceRef" IS NOT NULL
) ranked
WHERE d."id" = ranked."id" AND ranked.copy > 1;

-- Partial, which the Prisma schema cannot express: farm chunks legitimately
-- repeat a source and a reference.
CREATE UNIQUE INDEX "KnowledgeChunk_global_external_key"
    ON "KnowledgeChunk" ("source", "sourceRef", "chunkIndex")
    WHERE "tenantId" IS NULL AND "sourceType" = 'EXTERNAL';

-- 3. Farm articles written in Bulgarian and stored as English.
--
-- The New Article dialog sent no language and the repository stored 'en', so
-- shared Bulgarian passages outranked a farm's own. The same rule as
-- src/lib/knowledge/article-language.ts: more Cyrillic letters than Latin ones
-- once the markup is removed. (The Cyrillic block is written as a literal range:
-- a \u escape matches nothing on a server whose encoding is not UTF-8.) GLOBAL
-- articles name their own language.
UPDATE "KnowledgeArticle" a
SET "language" = 'bg'
FROM (
    SELECT art."id",
           regexp_replace(
               regexp_replace(
                   concat_ws(' ', art."title", art."summary", v."contentText"),
                   '<[^>]*>', ' ', 'g'),
               '&#?[a-zA-Z0-9]+;', ' ', 'g') AS body
    FROM "KnowledgeArticle" art
    LEFT JOIN "KnowledgeArticleVersion" v ON v."id" = art."currentVersionId"
    WHERE art."tenantId" IS NOT NULL AND art."language" = 'en'
) t
WHERE a."id" = t."id"
  AND length(regexp_replace(t.body, '[^Ѐ-ӿ]', '', 'g'))
    > length(regexp_replace(t.body, '[^A-Za-z]', '', 'g'));

-- The chunks copy the article's language. This also corrects an article whose
-- language was edited in the app, which never reached its chunks.
UPDATE "KnowledgeChunk" c
SET "language" = a."language"
FROM "KnowledgeArticle" a
WHERE c."articleId" = a."id"
  AND c."tenantId" IS NOT NULL
  AND c."tenantId" = a."tenantId"
  AND c."sourceType" = 'KB'
  AND c."language" IS DISTINCT FROM a."language";
