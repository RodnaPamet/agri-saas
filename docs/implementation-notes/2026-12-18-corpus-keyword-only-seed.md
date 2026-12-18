# 2026-12-18 — Seeding the RAG corpus without embeddings

## Design

On 2026-12-18 the production `KnowledgeChunk` table held **0 rows**, global or tenant. The VM has no embeddings
backend configured: `AI_EMBED_BASE_URL`, `AI_EMBED_API_KEY` and `AI_BASE_URL` are all unset. `dist/seed.mjs corpus`
refuses to run without a backend, by design (`assertEmbeddingBackendConfigured`), so the corpus had never been
seeded, and every `/knowledge/ask` retrieved nothing.

The owner chose to seed keyword-only now and add embeddings later. Two changes make that safe:

- **`ingestGlobalCorpus(prisma, entries, { keywordOnly: true })`** writes the chunks without vectors. It skips the
  backend preflight and never resolves an embedding provider. It is reached only by
  `dist/seed.mjs corpus --keyword-only`. The licence check and the dose/PHI check still run.
- **The default (embedded) mode back-fills.**
  - Besides writing new chunks, it reads the corpus's GLOBAL chunks whose `embedding` IS NULL. That is one bounded
    raw read, and it runs only when some chunk is already present.
  - It embeds their texts in the same single embed call as the new chunks, and reports them as `backfilled`.
  - Without this, idempotence on `(source, sourceRef)` would skip a keyword-only chunk for ever. Nothing else embeds
    a GLOBAL chunk: `embed-chunks` handles tenant chunks only.

## Files

| File | Role |
|---|---|
| `scripts/rag/corpus.ts` | `IngestCorpusOptions.keywordOnly`, the back-fill, `chunkData` / `writeEmbedding` helpers |
| `scripts/seed.ts` | `corpus --keyword-only`; the step's report names which mode ran |
| `tests/unit/rag-corpus-embedding-guard.test.ts` | keyword-only writes with no backend and never embeds; still licence-checks; the default mode back-fills, and makes no embed call when nothing is missing |
| `docs/deployment.md`, `CLAUDE.md` | the runbook and the seeding paragraph |

## Decisions

- **Explicit, never a fallback.** The plain `corpus` still refuses without a backend. A refusal that degraded into a
  keyword-only seed would be the silent outcome that preflight exists to prevent, so the operator has to type the
  flag.
- **`all` is unchanged.** It runs the plain mode, so on the VM its `corpus` step still fails loudly until a backend
  exists.
- **The back-fill reads only the corpus's own refs**, never every NULL global chunk, so a global chunk from another
  source is not swept into this script's embed call.
- **The step's report names the mode**, and the keyword-only one says how the vectors get filled in later.
