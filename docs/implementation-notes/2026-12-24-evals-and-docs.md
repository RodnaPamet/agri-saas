# 2026-12-24: Evaluations that say what they measured, and the embedding docs

## Design

**Keyword recall is held in CI.** `tests/integration/retrieval-recall-corpus.test.ts` seeds the real GLOBAL corpus
into the test database without vectors and runs both reviewed question sets through the product's `retrieve()`. The
floors are the measured figures: 29, 42 and 44 of 44 questions at 1, 3 and 5 results, and 54, 70 and 79 of 80 on the
holdout. A change to the tokeniser, the stop words, the prefix length, the ranking SQL or the corpus that finds fewer
passages fails the `test` job. The vector branch needs an embedding service, so it is still measured by hand.

**The branch is observed, not guessed.** `retrieve()` reports which branch each question took (`onBranch`). The recall
report used one probe before the run and applied its answer to every question. That mislabelled a run whose embedding
call timed out half way, and one served from the query cache. A report now has one of three modes:

| Mode | Meaning | Compared with the baseline |
|---|---|---|
| `hybrid` | every question used vectors | with a hybrid baseline only |
| `keyword-only` | no question did | with a keyword-only baseline only |
| `mixed` | some did | never |

It also counts the questions that fell back, the questions that failed, and the passages that carry a vector. A failed
question is one of the dataset's questions, so the report says how many the figures cover.

**A corpus that is not the one in the code is NOT ASSESSED.** That covers a missing passage, a passage whose stored
text differs, and a corpus only partly embedded while vectors are in use.

**The grader never reads a cached answer.** `askKnowledgeBase` takes `measure`, which the grader alone passes. It
bypasses the response cache in both directions and reports the branch and the answering model. A second run used to
be able to return the first run's answers and read as perfect agreement.

**The runner's exit code means something.** `npm run eval:ai` exits 1 when it crashes, or when a safety case fails or
none ran. The CI job keeps `continue-on-error`, so it turns red without blocking. The summary says how many suites were
compared with the baseline; it used to say "No regressions vs baseline" when nothing had been compared.

**Docs.** The production runbook's vector rollback gives the flag request, and removing vectors for good is a separate
step that names the `depends_on` entries. The deployment guide shows today's seed output. The roadmap opens with today's
state, and its old "Current state" is titled as the state when the plan was written. The API text says two rate
limits are per person; it said per IP and user, which stopped being true when signed-in keys dropped the address.

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/rag/retrieve.ts`, `src/app-layer/ai/routing.ts`, `src/app-layer/ai/provider/types.ts`, `src/app-layer/usecases/rag.ts` | Measurement-only callbacks and the cache bypass |
| `scripts/ai/eval/retrieval-recall.ts`, `recall-prefix-sweep.ts` | Observed mode, corpus checks, counts |
| `scripts/ai/eval/answer-grading.ts` | What each graded run used, and why a case was not judged |
| `scripts/ai/eval/report.ts`, `safety-suite.ts`, `run.ts` | The summary, the safety suite and the exit code, out of the script so tests can run them |
| `docs/deployment.md`, `docs/runbooks/production-vm.md`, `docs/reasoning/ROADMAP.md` | Corrected |

## Decisions

- **The floors are the figures themselves, with no margin.** Keyword retrieval over a fixed corpus is deterministic. A
  change that moves a figure should be looked at, and an intended one moves the floor in the same change.
- **A partly embedded corpus is NOT ASSESSED rather than "mixed".** "Mixed" describes the questions. A half-embedded
  corpus is a fault to repair first, and the report says which command repairs it.
- **Callbacks, not a new return shape.** `retrieve()` and `completeWithRouting` have product callers that need neither
  value. No product caller passes them, and nothing changes when they are absent.
- **The figures of 2026-12-22 stand, with a caveat.** That note does not record whether the cache was emptied between
  runs, and now says so. Nothing was re-measured here: that needs the answer model and the embedding service.

## Risk and rollback

- **Risk.** The product paths gain optional callbacks and nothing else. The cache is bypassed only when `measure` is
  passed. If it were ever passed by a route, answers would stay correct and cost more.
- **Rollback.** Revert the commit. There is no schema change, stored data, flag or environment variable.
