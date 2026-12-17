# 2026-12-17 — Retrieval-only recall@k over the GLOBAL corpus (roadmap A4)

**Commit:** see the `claude/agri-retrieval-recall` branch (stacks on `claude/agri-advisor-live`, #3509). Refs #3505.

## Design

A fourth suite in the eval runner, `retrieval-recall`, grades the step before
the answer: for a farmer's question, does `retrieve()` — the real hybrid
vector + keyword search `askKnowledgeBase` and the advisor use — put a passage
that answers it in its top k?

```
datasets/retrieval-recall.json  44 Bulgarian questions, each labelled with every
                                GLOBAL_CORPUS sourceRef that answers it
        │
retrieval-recall.ts             DATABASE_URL? → read the labelled passages' GLOBAL
                                chunks (raw pg, 3 s connect timeout)
                                all 44 present? → probe the embedding provider
                                retrieve() will use → mode
                                positive control: a passage's own opening words
                                must bring it back
                                retrieve(ctx, { query, topK: 5, language: 'bg' })
                                chunk id → sourceRef
        │
score.ts recallAtK              share of questions with a relevant ref in the
                                top k; empty population → null
```

The report carries recall@1/3/5 overall and split by the language of the
relevant passage (the bg passage and its en translation are both labelled; the
split shows whether the Bulgarian passage itself surfaces). The suite's
`meanScore` is recall@5; `mode` and the breakdown ride on the suite summary
and in `report.json`'s `retrieval` block.

## Files

| File | Role |
|---|---|
| `scripts/ai/eval/datasets/retrieval-recall.json` | The labelled questions (drafts, `labelledBy: claude`, `reviewStatus: draft`) |
| `scripts/ai/eval/retrieval-recall.ts` | The suite: preconditions, mode probe, positive control, the run |
| `scripts/ai/eval/score.ts` | `recallAtK`, `restrictRelevant` (pure) |
| `scripts/ai/eval/run.ts` | Runs the suite, prints the recall table, mode-aware delta |
| `scripts/ai/eval/baseline.json` | `retrieval-recall` recorded NOT ASSESSED (the CI contract) |
| `tests/unit/eval-retrieval-recall.test.ts` | Labels exist and cover the corpus; recall@k on hand-built rankings |

## Decisions

- **Not assessed is a reason, never a number.** No `DATABASE_URL`, an
  unreachable server, an unmigrated schema, a corpus not fully ingested, a
  failed positive control, or `retrieve()` failing every question each report
  NOT ASSESSED naming the cause. The CI job `AI evals (non-blocking)` has no
  database, so there the suite is not assessed and the baseline is `null`.
- **The mode is measured, not inferred from configuration.** `retrieve()`
  degrades to its keyword branch silently when the embedding provider throws,
  so the suite asks the same provider (`getEmbeddingProvider()`) for one
  embedding first. Hybrid only when it answers and every labelled passage
  carries an embedding; otherwise keyword-only with the reason. A delta against
  the baseline is taken only between two runs in the same mode.
- **The positive control is what makes a zero readable.** A query equal to a
  passage's own opening 60 characters must return that passage. Without it, a
  read that sees no GLOBAL rows (a context or row-security fault) would report
  recall 0.000 exactly as the keyword branch genuinely does.
- **No offline embedding fixture.** The repository has no deterministic
  embedder, and the production model (nomic-embed-text, 768 dims) was not
  reachable from the session that built this (Hugging Face is blocked by the
  sandbox; no Ollama). A made-up embedder would measure itself, so the vector
  branch is left unmeasured rather than faked.
- **Questions paraphrase their passage.** Natural farmer wording, Bulgarian
  agronomy terms a farmer uses (BBCH, NDVI, пита, братене) kept; distinctive
  passage phrasing avoided where a natural paraphrase exists. Six questions
  carry more than one topic's passages where two passages genuinely answer them
  (each with a `note`). The register question is labelled with the register
  passage alone: every scouting passage says "check the БАБХ register", but
  only that passage says what the register holds.
- **Measured once locally (keyword branch only).** A scratch Postgres 16 +
  pgvector on :5434, database `agri_saas_recall`, migrated with
  `prisma migrate deploy`, the 44 passages inserted without embeddings (the
  repo's `rag:ingest` refuses to run without an embedder, and the keyword
  branch reads no embedding). Positive control passed; recall@1/3/5 =
  0.000 / 0.000 / 0.000 overall and in both language splits. The keyword branch
  is `text ILIKE '%<whole question>%'`, which no natural question satisfies —
  so without the vector branch, retrieval returns nothing for every one of the
  44 questions. That is a finding about the keyword branch, not about the
  labels.
- **Reproducing it.** Point `DATABASE_URL` at a migrated database with the
  GLOBAL corpus ingested (`npm run rag:ingest`, which needs an embedder; that
  also gives the hybrid figure) and run `npm run eval:ai`.
