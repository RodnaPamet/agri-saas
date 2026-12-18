# 2026-12-18 — RAG keyword branch, tokenised (roadmap A4)

**Commit:** see the `claude/agri-keyword-tokens` branch. Owner decision 2026-12-18; follows the measurement in agri-saas#3538 (`docs/implementation-notes/2026-12-17-retrieval-recall.md`).

## Design

`retrieve()` has two branches: vector (cosine over `KnowledgeChunk.embedding`) and keyword. The keyword branch was
`text: { contains: query, mode: 'insensitive' }` — the WHOLE question as one substring. No natural question is a
substring of a passage, so keyword-only recall@1/3/5 over the 44 `retrieval-recall` questions was 0.000. That branch is
the ONLY result whenever the embedding call fails (unconfigured or unreachable backend), so in that condition a farmer
asking in plain words got nothing back, and `safety/advisor.ts` then refuses on empty retrieval.

```
question ── keywordTerms() ──▶ ['пръск', 'пшени', 'ръжда', …]   (pure, ≤ 8 terms)
                                     │ none → keyword branch reads nothing
                                     ▼
   SELECT …, (Σ ("text" ILIKE '%term%')::int)::int AS "hits"
     FROM "KnowledgeChunk"
    WHERE <tenant or GLOBAL> AND ("text" ILIKE '%t1%' OR …)
    ORDER BY "hits" DESC, length("text") ASC, "id" ASC
    LIMIT topK × 4
                                     │
   score = 0.2 × hits / terms + language bonus      (keyword-only hit)
   vector score += 0.2 × hits / terms               (corroboration)
```

`keywordTerms` (`src/app-layer/ai/rag/keyword-terms.ts`): runs of `\p{L}\p{N}`, lower-cased (`bg` locale), three
letters or more, a small Bulgarian + English stop-word list dropped, repeats dropped, words over five letters cut to a
five-letter prefix, at most eight terms (the longest words, ties by first occurrence, returned in question order).

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/rag/keyword-terms.ts` | The terms (pure): rules, stop words, prefix, cap |
| `src/app-layer/ai/rag/retrieve.ts` | Keyword branch: one raw query, OR of terms, ranked and bounded in SQL; score by term share |
| `tests/unit/rag-keyword-terms.test.ts` | Cyrillic, punctuation, digits, stop words, prefix, cap, empty |
| `tests/unit/rag-retrieve.test.ts` | The fake `$queryRaw` routes the two branches; statement shape, ranking, bound, stop-word-only query |
| `tests/integration/rag-keyword-retrieve.test.ts` | Real Postgres, embedding failing: a natural Bulgarian question finds its passage first; ranking; tenant isolation |
| `tests/guardrails/schema-index-coverage.test.ts` | `KnowledgeChunk` leaves `LIST_MODELS_TENANT_INDEX_SUFFICIENT`: no `findMany` reads it any more, so the entry was stale |
| `scripts/ai/eval/retrieval-recall.ts` | Doc comments describe the new branch |
| `scripts/ai/eval/baseline.json` | Note records both keyword-only readings; `meanScore` stays `null` (CI has no database) |
| `docs/reasoning/ROADMAP.md`, `docs/reasoning/Review.csv` | A4 bullet and A4.H row carry the figures |

## Measurement

Local Postgres 16 on :5434, database `agri_saas_recall` (migrated; the 44 GLOBAL passages inserted without
embeddings, as in #3538). `DATABASE_URL=… npm run eval:ai`; the embedding probe fails (no credentials), so the suite
runs `keyword-only` and says so. Positive control passed in both runs.

| keyword-only, 44 Bulgarian questions | recall@1 | recall@3 | recall@5 |
|---|---|---|---|
| before (origin/main, whole-question substring) | 0.000 | 0.000 | 0.000 |
| after, any relevant passage | **0.659** | **0.955** | **1.000** |
| after, Bulgarian passages only | 0.659 | 0.955 | 1.000 |
| after, English passages only | 0.000 | 0.000 | 0.000 |

The English split is zero by construction: an English passage holds no Bulgarian word (only Latin abbreviations such
as BBCH could match), and the bg/en pairs are both labelled, so the overall figure is the Bulgarian one.

The prefix length was chosen by running the branch's own ranking over the same 44 questions and 44 passages (an
in-memory replica; the no-cut and five-letter rows were then confirmed with the real eval and matched exactly):

| prefix cut | recall@1 | recall@3 | recall@5 |
|---|---|---|---|
| none | 0.432 | 0.773 | 0.909 |
| 4 letters | 0.705 | 0.932 | 0.977 |
| **5 letters** | 0.659 | **0.955** | **1.000** |
| 6 letters | 0.568 | 0.909 | 1.000 |
| 7 letters | 0.568 | 0.886 | 1.000 |
| 8 letters | 0.477 | 0.795 | 1.000 |

(With ties left in corpus order instead of going to the shorter chunk, five letters gave 0.659 / 0.909 / 0.977.)

## Decisions

- **Ranked in the database, not in memory.** The brief for this change proposed a Prisma `OR` of `contains` with a bounded
  `take`, ranked in memory. An unordered `take` keeps whichever rows Postgres meets first, so once a common word
  ("пшеница") matches more chunks than the bound, the best match can be dropped before it is ever counted — a defect
  invisible on a 44-passage corpus. The same filter as raw SQL with `ORDER BY "hits" DESC` costs the same scan and
  returns the best matches. Still one statement, no read in a loop, bounded by `LIMIT topK × 4`, tenant filter
  inlined as in the vector branch, inside `runInTenantContext` (RLS applies). Every term is letters and digits only, so
  no `%` or `_` reaches an `ILIKE` pattern, and each is a bound parameter.
- **Score by the share of terms held.** A full match scores the old fixed 0.2 (so the old keyword semantics are the
  limit case), a partial one its share. The corroboration bump to a vector hit is scaled the same way: a single common
  word should not add what a whole-question match used to. The language bonus is unchanged, so a Bulgarian chunk
  holding fewer terms can still outrank a foreign one holding more — "prefer, don't exclude", as for vector hits.
- **Ties go to the shorter chunk.** Equal match counts in a shorter text are denser matches. Deterministic, and it
  measured slightly better (above).
- **A five-letter prefix, not a stemmer.** A substring already covers a suffix the PASSAGE adds (definite articles,
  plurals); the prefix covers one the QUESTION adds. Five letters measured best on recall@3/@5; four letters won
  recall@1 but a four-letter fragment sits inside many unrelated words, and that noise grows with a corpus far larger
  than the 44 passages measured. The value was chosen on the same questions it is reported on, so the planned
  80-question holdout is where it is checked; it is one constant (`TERM_PREFIX_LENGTH`).
- **Longest eight terms, not the first eight.** After stop words, short words are the likelier leftovers; long words
  are the domain nouns that pick a passage. The cap bounds the statement (two `ILIKE`s per term) whatever a caller
  sends.
- **A question of stop words reads nothing.** No terms → no keyword query, rather than every row.
- **No trigram index.** The branch scans `KnowledgeChunk` as the old `contains` did; an index is a separate decision
  once the table's production size calls for it.
- **The baseline stays `null`.** CI has no database, so `retrieval-recall` is NOT ASSESSED there; the two local
  readings are recorded in the baseline's note and here, never as a `meanScore`.
