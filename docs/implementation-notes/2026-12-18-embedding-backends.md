# 2026-12-18 — Two embedding backends, ready to be measured

**Commit:** see the pull request from `claude/agri-embedding-backends`.

Owner decision, 2026-12-18: make two embedding backends work so the hybrid
retrieval figure (ROADMAP A4) can be measured on each, and pick one afterwards.
Production is unchanged: no embedding variable is set there, and retrieval stays
keyword-only.

## Design

```
                      AI_EMBED_BACKEND
                ┌─────────────┴─────────────┐
               tei                        openai
   HuggingFace TEI, /v1/embeddings    api.openai.com/v1
   intfloat/multilingual-e5-base      text-embedding-3-small
   768 natively, no `dimensions`      1536 natively → sent dimensions: 768
                └─────────────┬─────────────┘
             OpenAiCompatibleProvider.embed()
             · `dimensions` only when sendsEmbedDimensions(backend) — openai alone
             · every vector checked against EMBED_DIM (768), else AiProviderError
```

Both are new values of `AiBackend`, accepted by `AI_EMBED_BACKEND` and NOT by
`AI_BACKEND`, so no completion is ever routed to either. Neither is inferred from
a host: inferring `openai` from `api.openai.com` would also have moved the
capability flags of anyone pointing `AI_BASE_URL` there for completions.

Prefixes. e5 is trained with `query: ` on a search and `passage: ` on a stored
passage. Two optional variables, `AI_EMBED_QUERY_PREFIX` and
`AI_EMBED_PASSAGE_PREFIX`, are applied by `asEmbeddingQueries` /
`asEmbeddingPassages` (`src/app-layer/ai/provider/index.ts`):

| side | site |
|---|---|
| query | `rag/retrieve.ts` — the search question, and nothing else |
| passage | `scripts/rag/corpus.ts` (GLOBAL seed) and `jobs/embed-chunks.ts` (tenant chunks) — the only two ingest paths |

The stored chunk text is never prefixed; only what the model is given is.

The query-embedding cache was keyed on the model NAME. It is now keyed on the
whole identity — backend, model, requested width, query prefix
(`embeddingCacheIdentity()`) — so a vector cached under one backend is never
served while the other is configured.

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/provider/types.ts` | `openai` and `tei` backends; `embedDimensions` on the config; `EmbeddingCacheIdentity` |
| `src/app-layer/ai/provider/openai-compatible-provider.ts` | Their capabilities; `sendsEmbedDimensions`; `dimensions` on the request; the width check |
| `src/app-layer/ai/provider/index.ts` | `embedDimensions: EMBED_DIM` on the embedding provider; `embeddingCacheIdentity`; the prefix helpers |
| `src/env.ts` | The two enum values; the two prefix variables |
| `src/lib/cache/ai-cache.ts` | Embedding cache keyed on the identity |
| `src/app-layer/ai/rag/retrieve.ts` | Query prefix; cache identity |
| `src/app-layer/jobs/embed-chunks.ts`, `scripts/rag/corpus.ts` | Passage prefix |
| `tests/unit/embedding-backends.test.ts` | The gate, `dimensions` to OpenAI only, the width refusal, the prefix helpers, the identity |
| `tests/guards/embedding-prefix-sides.test.ts` | Every file that embeds names exactly one side; the query side is retrieval alone |
| `deploy/env.prod.example`, `docs/deployment.md`, `docs/ai-data-flow.md` | Two working examples; what leaves the box |

## Decisions

- **`tei` is its own value rather than reusing `ollama`.** It was cheap, and
  `AI_EMBED_BACKEND=ollama` against a TEI URL would have worked on the wire
  while saying the host is something it is not: the `ollama` capability row
  claims chat, tools and streaming, which TEI does not serve, and `ollama` is
  the value the rest of the codebase reads as "the local Ollama" (host
  inference, the completion router's local-first rule). `tei` declares
  embeddings only. No `dimensions` is sent to it either way.
- **`dimensions` is an allowlist of one, decided in the provider.** Every other
  OpenAI-compatible host either rejects an unknown parameter or ignores it, and
  an ignored width only shows at the width check. The factory passes the width
  to every embedding provider; whether it reaches the wire is
  `sendsEmbedDimensions`, so a backend added later is safe by default.
- **The width is checked inside the provider.** Before, the first check was
  `toVectorLiteral`, outside retrieval's degrade handler, so an OpenAI key set
  without `AI_EMBED_BACKEND=openai` (1536 wide) would have failed every search.
  Now it is a provider error: retrieval degrades to keyword-only with a WARN
  naming the width, and ingestion throws before writing anything.
- **One separating space is guaranteed.** A prefix not ending in whitespace gets
  one, because Compose trims an unquoted trailing space and every known
  convention ends `: `. Unset prefixes leave every input byte-for-byte as before.
- **The prefix sides are enforced twice.** Behaviourally where each path is
  exercised (rag-retrieve, jobs-cron-fanout-wave-7, rag-corpus-embedding-guard),
  and as a census derived from the files, so a fourth embedding path cannot be
  added without naming its side. The eval runner's liveness probe is the one
  recorded exception: its vector is discarded.
- **Switching backends does not re-embed anything.** The seed and the
  embed-chunks job fill only NULL vectors, so a scratch measurement must clear
  `KnowledgeChunk.embedding` between backends. That is written in the env
  example and the runbook, and enforced by nothing; a model-tag column on the
  chunk would be the enforcing version and was left out of this change.
- **Not verified against a real server.** Every test uses a fake transport. No
  TEI or OpenAI endpoint was called, so the claims about either API's answer
  rest on its documentation, and the hybrid figure is still unmeasured.
