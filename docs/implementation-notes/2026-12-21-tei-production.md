# 2026-12-21 — Self-hosted embeddings (e5 in TEI) in production

**Commit:** see the pull request on `claude/agri-tei-production`.

## Design

Owner ruling 2026-12-21: retrieval in production is hybrid, on a self-hosted
embedding model, with no hosted provider. Round 8 measured the choice on the
same 44 passages in a scratch run on this VM: holdout recall@1 0.675 → 0.800
and recall@3 0.875 → 1.000 against keyword-only (ROADMAP A4).

```
app / worker ──(internal network)──▶ tei:80  (intfloat/multilingual-e5-base)
     │                                   │
     │ question: one request, 3 s,       │ weights fetched once from
     │ no retry, else keyword-only       │ huggingface.co into agrent-tei-data
     ▼
KnowledgeChunk.embedding (vector(768))
```

Two halves, and the order they reach production matters:

1. **Code.** The query embedding on the question path gets a deadline:
   `retrieve()` passes `QUERY_EMBED_TIMEOUT_MS` (3 s), and the provider turns a
   caller-set `timeoutMs` into SDK request options `{ timeout, maxRetries: 0 }`.
   A timeout lands in the existing catch, so the question is answered from the
   keyword branch with one WARN. Ingestion (the corpus seed, `embed-chunks`)
   passes no deadline and keeps the SDK defaults, with no options argument at all.
2. **Compose.** A `tei` service, and the six `AI_EMBED_*` keys in the app and
   worker `environment:` blocks. Applied by `deploy/apply.sh` only after
   Watchtower has shipped the image carrying the deadline, so the question path
   is bounded from the first request that embeds.

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/provider/types.ts` | `AiEmbedOptions.timeoutMs` |
| `src/app-layer/ai/provider/openai-compatible-provider.ts` | a deadline is one bounded request per slice |
| `src/app-layer/ai/rag/retrieve.ts` | `QUERY_EMBED_TIMEOUT_MS`, passed on the query side only |
| `deploy/docker-compose.vm.yml` | the `tei` service, its volume, the app/worker wiring |
| `tests/guards/vm-compose-resource-limits.test.ts` | budget 11 → 12.5 GiB, with the measurement |
| `deploy/env.prod.example`, `docs/ai-data-flow.md`, `docs/runbooks/production-vm.md` | production now sets embeddings in compose; the runbook's §1d |

## Decisions

- **Without a deadline the SDK waits 10 minutes and retries twice.** With TEI
  on the question path, a hung or restarting TEI would hold every advisor
  question for that long before the fallback. 3 s is far above one short
  query's embed time on this host and far below a farmer's patience.
- **The wiring is in compose, not `.env`.** An `environment:` entry beats
  `env_file`, and a new `.env` key needs a recreate that Watchtower never does
  (CLAUDE.md, Production VM). In compose the values are reviewed, drift-checked
  and applied by `apply.sh`.
- **Pinned twice.** The image by digest (the #3189 rule for third-party images)
  and the model by Hugging Face commit, because `--model-id` alone follows the
  repository's main branch, so an upstream re-push would change every vector on
  the next recreate with no diff in this repository.
- **`depends_on: service_started`, not healthy.** The app must boot and answer
  keyword-only while the model loads, the same reasoning as `redis-cache`.
- **Budget 11 → 12.5 GiB** (owner ruling). Ceilings sum to ~12.1 GiB. Measured
  the same day: the whole host used 4.3 GiB of 16, 11.6 GiB available. TEI's
  2 GiB ceiling sits above its measured 1.8 GiB peak while embedding the corpus.
- **Hosted OpenAI stays wired and unused.** Choosing it later is a privacy-notice
  and sub-processor change first, not a configuration change.

## Rollout (2026-12-21)

- The image carrying the 3 s deadline reached app and worker through
  Watchtower first (`timeoutMs:3e3` read in the running bundle), then
  `deploy/apply.sh` created `tei` and recreated app and worker. readyz,
  the manifest and the service worker answered 200 from the VM; the
  script's own outside checks could not reach the host from a sandbox
  whose proxy refuses it, so they were made on the VM instead.
- TEI downloaded the model in 63 s and was healthy with no restart.
- `seed.mjs corpus` embedded the 44 GLOBAL passages (0 left without a
  vector; no tenant passages exist).
- Production recall, read-only in the app container: 0.864 / 1.000 /
  1.000 on the 44 questions and 0.800 / 1.000 / 1.000 on the 80-question
  holdout, the scratch figures exactly. No embedding timeout or failure
  was logged.
- TEI holds 1.68 GiB of its 2 GiB at rest; the host had 9 GiB available.
- `deploy/check-drift.sh` reported every file and all 11 services in sync.
- Live fallback check (2026-12-22, owner's go-ahead). One `retrieve()` per
  fresh process in the app container, with a query string the embedding
  cache had never seen, so TEI was actually asked:
  - TEI paused (`docker pause`, so the request hangs rather than being
    refused): 4,235 ms, 6 results scored 0.22–0.25 (keyword-only), one
    "degrading to keyword-only" log line.
  - Control, TEI running: 1,953 ms, 6 results scored 1.02–1.14 (hybrid),
    no fallback line.
  Both times include about 1 s of process start, database connection and
  cache read, so a question in the running app waits about 3 s. TEI was
  paused for a few seconds, came back healthy with no restart, and
  readyz answered 200.
