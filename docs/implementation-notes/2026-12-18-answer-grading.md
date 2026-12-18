# 2026-12-18 — Reference answers and answer grading (roadmap A4)

## Design

Retrieval recall says whether the labelled passage comes back; it says nothing about the answer built from it.
The owner asked for reference answers first, then grading against them.

- **Reference answers.** Each of the 124 questions (44 development, 80 holdout) carries `referenceAnswer`,
  `referenceStatus` and `referenceReviewedOn`. Each answer is one to three Bulgarian sentences drawn only from the
  question's labelled passage(s): no dose, date or figure the passage does not give. Claude drafted and checked
  them against the passage text; the owner ruled on three flagged cases one by one and approved the rest together.
  One holdout question (`register-check-h03`) was reworded on the owner's ruling to drop «по закон», which its
  passage does not say.
- **Grading.** `runAnswerGrading` runs `askKnowledgeBase` per question under the eval's offline context (GLOBAL
  corpus only) and grades three criteria:
  - `agrees` — a judge model: the answer states the reference's key facts and contradicts none;
  - `supported` — the judge: every claim is in the numbered sources the answer was given;
  - `cites` — code: a cited `[n]` maps to a labelled passage.
  A case passes on all three. The fixed "not in my sources" reply never agrees.
- **Not assessed, never zero.** Unreviewed references, no judge, no database, a partly ingested corpus, or no case
  answered and judged all give `assessed: false` with a reason and a null rate. A case whose answer or verdict fails
  is counted in `notAssessed` and left out of the population.
- **Prefix.** `askKnowledgeBase` gains a measurement-only `keywordPrefixLength`, forwarded to `retrieve()` only when
  given (the seam the recall sweep already uses), so answers can be graded at prefixes 4 and 5 before the owner
  decides the prefix.

## Files

| File | Role |
|---|---|
| `scripts/ai/eval/datasets/retrieval-recall*.json` | reference answers and their review |
| `scripts/ai/eval/answer-grading.ts` | the grading (pure helpers + runner) |
| `scripts/ai/eval/answer-grading-run.ts` | CLI: one JSON line of figures per dataset and prefix |
| `scripts/ai/eval/retrieval-recall.ts` | exports the corpus-chunk reader the grading reuses |
| `src/app-layer/usecases/rag.ts` | the measurement-only prefix option |
| `tests/unit/eval-answer-grading.test.ts` | references reviewed, the code criterion, NOT ASSESSED cases, the prefix seam |

## Decisions

- **Citation is decided in code**, not by the judge: it is checkable exactly, and a judge asked to map numbers to
  labels would be a second place for that mapping to drift.
- **Agreement is on key facts only.** A reference is short; a good answer may add correct detail. The judge is told
  extra correct detail is fine and a missing key fact is not.
- **No baseline entry.** The figures need production's corpus and a model judge, so they are recorded in the roadmap
  when measured rather than gated in CI, like the retrieval recall figures.
- **The judge is `getAiProvider()`** in the run's own process, so a one-off run can choose it (AI_BACKEND, AI_MODEL)
  without touching the product's routing.
