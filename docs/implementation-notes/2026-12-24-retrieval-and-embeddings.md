# 2026-12-24 — Retrieval and embeddings hardening

Follow-up to the review of the answer-quality roadmap (steps A4 and A5). The
self-hosted embedder went live on 2026-12-21; these are the defects that only
show once farms publish articles of their own, or once the embedder is slow.

## Design

**Embedding a farm's article.** `embed-chunks` used to call the embedder inside
one interactive transaction. TEI runs on one CPU, Prisma gives such a
transaction 5 seconds, and an ordinary article takes longer: the vectors were
computed and then rolled back, twice, and nothing tried again.

```
read up to 128 chunks with no vector   short transaction
spend gate                             no transaction
for each request of at most 32:
    embed                              no transaction, 5 min deadline
    write                              short transaction, only where the vector
                                       is still NULL and the text unchanged
full batch and progress made  → the job queues itself again
```

An hourly `embed-chunks-sweep` (:25) takes what is left over: a job that failed,
a farm the spend gate refused, or every farm chunk after a model switch. It is
one job that takes one farm after another for at most 30 minutes, because
parallel runs would only slow each other on the single CPU. It leaves a farm
alone when a vector was written there in the last half hour. It skips deleted
farms. With no embedding backend configured the job and the sweep do nothing and
succeed, because that is a supported state.

**A chunk with no vector.** Fusion adds a vector part and a keyword part, so a
chunk with no vector ranks below every chunk that has one, however well it
matches. `retrieve()` now keeps up to two places (one below six results) for
such chunks when they match at least half of the question's terms. When every
chunk has a vector the result is exactly what it was.

**Exact search.** The ivfflat index was created together with an empty table, so
its centroids were trained on nothing and one list in a hundred was read before
the farm filter. Reproduced on a scratch database: with about 1,550 farm chunks
the planner chose it and 4 of 12 results were true nearest neighbours. The index
is dropped; the farm-leading index narrows the scan and the rest is exact.

**The corpus seed.** It only ever inserted. It now brings the table in line with
the corpus in the image: a corrected passage is rewritten and its vector
rebuilt, one withdrawn from the corpus is deleted, and a partial unique index
stops two runs at once from writing every passage twice.

**Language.** The New Article dialog sends none and the repository stored `en`,
so shared Bulgarian passages were preferred to a farm's own Bulgarian article.
The language is now the caller's, else the text's, else the author's app
language. The text says `bg` with more Cyrillic letters than Latin ones, and `en`
with at least 200 Latin letters and at most one Cyrillic letter for every ten. A
title with no body, or a mixture, says nothing. An edit of a field the chunks copy
(language, crop tags, regions, growth stages, title) reaches them, keeping their
vectors when the paragraphs are the same.

**The query cache.** Its key carries the model revision (`AI_EMBED_REVISION`,
which a guard holds equal to TEI's `--revision`), and an entry lives for one
hour instead of 30 days.

**Signals.** `/api/readyz` reports `capabilities.embeddings` (`state`,
`missingVectors`), watched and never gating. The count leaves out deleted farms,
as the sweep does. It includes a farm whose AI allowance is spent, so `many` can
mean that too; the sweep's `refused` says which. `ai.embedding.fallback` counts
questions answered without vectors after a failed call.
`FEATURE_FLAGS_FORCE_OFF` selects keyword-only.

**The audit rows of a reindex.** The job ran under an invented user id, and
`AuditLog.userId` is a foreign key, so the audit row of every chunk write was
lost with an `audit.write_failed` line. It now runs through `withTenantDb`,
which names no person, and the rows are stored as SYSTEM with no user.

## Files

| File | Role |
|---|---|
| `src/app-layer/jobs/embed-chunks.ts` | the job, and the sweep |
| `src/app-layer/jobs/{executor-registry,schedules,types}.ts` | re-queue, schedule |
| `src/app-layer/jobs/reindex-knowledge-article.ts` | tags without losing vectors, audit rows kept |
| `src/app-layer/ai/rag/retrieve.ts` | reserved places, kill switch, counter |
| `src/app-layer/ai/rag/embeddings-capability.ts` | the readyz reading |
| `src/app-layer/ai/provider/embedding-config.ts` | backend resolution without the SDK, so readyz can use it |
| `src/lib/cache/ai-cache.ts` | revision in the key, one hour |
| `src/lib/knowledge/article-language.ts` | the language a text says it is in |
| `scripts/rag/corpus.ts` | corrections, withdrawals, no duplicates |
| `prisma/migrations/20261224110000_knowledge_retrieval_hardening` | index dropped, unique index, languages corrected |
| `infra/alerts/embeddings.yml` | the two alerts to create |
| `tests/integration/knowledge-{vector-retrieval,corpus-seed}.test.ts` | hybrid retrieval, the job and the seed over real pgvector rows |

## Decisions

- **Hourly sweep, not daily.** It costs one query when nothing is missing, and
  an article that waits a day is an article the farmer thinks is broken.
- **At most two reserved places, and a threshold.** Without the threshold any
  unembedded chunk sharing one word would push out a good passage.
- **The sweep refuses to hide an outage.** If every farm failed and nothing was
  written, the job fails.
- **No HMAC on the cache key.** A keyed hash would stop somebody who reads the
  cache from testing a guessed question. The one-hour life removes most of that
  value, the entry names no person or farm, and a key would tie the cache to
  secret rotation. Left out on purpose.
- **The seed reads the whole corpus as the truth only when told to**
  (`complete: true`, the two CLIs). A caller passing a subset deletes nothing.
- **The alerts are a contract, not a resource.** Creating them in GCP is an
  operator step, after the field is served.

## Risk assessment

- **Migration.** One index dropped, one partial unique index created, duplicate
  shared passages deleted (an embedded copy is kept), and the language of farm
  articles corrected from `en` to `bg` where the text is mostly Cyrillic. No
  column or table is removed, and the previous image runs unchanged on it. The
  table held 44 shared passages on 2026-12-21, so locks are momentary.
- **A farm that really writes in English about Bulgarian products** keeps `en`,
  in the migration and for a new article with a paragraph or more of text. A new
  article with only a short Latin title takes its author's app language, which
  is `bg` unless they changed it; the language can be edited, and the edit now
  reaches the chunks.
- **More audit rows.** A reindex now writes one to two rows to a farm's audit
  chain instead of none. They hold the operation and a row count, no article
  text. Reverting the job's file stops them; the rows already written stay valid.
- **Load on TEI.** The sweep embeds one farm at a time. While it runs, a question
  may wait behind one request and fall back to keyword search after 3 seconds;
  before this change a publish did the same.
- **Cost of exact search.** It grows with one farm's chunks plus the shared
  ones. Add an index again only with a measured comparison on trained data.
- **The kill switch now changes answers' sources** (keyword search instead of
  vectors). That is the documented rollback state.

## Rollback

- Retrieval: `ai.keyword-only-retrieval` on, effective within 30 seconds.
- The sweep and the job: redeploy the previous image. Vectors already written
  stay valid. Remove the leftover `embed-chunks-sweep` repeatable only if the
  previous worker logs an unknown job; it is harmless.
- Migration: no inverse script is needed, because the previous image works on
  the result. The index can be recreated with the statement in
  `KnowledgeChunk`'s original migration; do that only for a measurement. The
  corrected languages are right for the previous image too.
- `AI_EMBED_REVISION` is read only for the cache key; without it the key says
  `null` and nothing fails.

## After deploying

All three were done on 2026-12-27. The corpus run changed nothing.

1. `deploy/apply.sh`, so the app and worker get `AI_EMBED_REVISION`.
2. `node dist/seed.mjs corpus` once, to apply corrections to the shared
   passages already stored.
3. Read `capabilities.embeddings`, then create the two alerts.
