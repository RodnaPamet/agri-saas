# 2026-12-18 — Retrieval recall holdout (roadmap A4)

**Commit:** see the `claude/agri-recall-holdout` branch. Owner decision 2026-12-18: ship the holdout as drafts and
review it later. Refs RodnaPamet/agri-saas#3559.

## Design

The keyword branch's five-letter prefix (`TERM_PREFIX_LENGTH`) was chosen on the 44 `retrieval-recall` questions, and
its figures were reported on the same 44. The holdout is 80 new Bulgarian questions over the same 44 GLOBAL corpus
passages, written after that choice, so the choice can be checked on questions it never saw. Later it is also the set
for grading answers.

```
datasets/retrieval-recall.json          44 questions, reviewed   ─┐
datasets/retrieval-recall-holdout.json  80 questions, drafts     ─┤
                                                                   ▼
runRetrievalRecall(ctx, dir, { file, suiteName, prefixLength? })
   │  report: suite, dataset, reviewed, prefixLength, mode, recall@1/3/5
   │  prefixLength present → retrieve({ …, keywordPrefixLength })   (measurement only)
   │  prefixLength absent  → retrieve({ … })                        (production's call)
   ├─ run.ts: both suites; a dataset with any draft case prints UNREVIEWED
   └─ recall-prefix-sweep.ts: both datasets × prefix 4, 5, 6, 7, none; one JSON line each, figures only
```

The dataset has the same schema as the first: each case is labelled with every passage that answers it, and with the
bg passage and its en translation together. Each topic has 3 or 4 questions; a cross-topic label carries a `note`.
The questions take another angle than the first set (timing, a symptom, a decision, the farmer's situation) and use
other words.

## Files

| File | Role |
|---|---|
| `scripts/ai/eval/datasets/retrieval-recall-holdout.json` | The 80 draft questions and their labels |
| `scripts/ai/eval/retrieval-recall.ts` | Dataset file, suite name and prefix length as options; `datasetReviewed`; the report names its suite, dataset, review status and prefix |
| `scripts/ai/eval/run.ts` | Runs the holdout as a second suite; labels a draft dataset's figures UNREVIEWED; `report.json`'s `retrieval` is now a list |
| `scripts/ai/eval/offline-context.ts` | The runners' offline context, moved out of `run.ts` so the sweep shares it |
| `scripts/ai/eval/recall-prefix-sweep.ts` | Both datasets at each prefix length in one process |
| `scripts/ai/eval/baseline.json` | A `retrieval-recall-holdout` entry, NOT ASSESSED offline (`meanScore: null`), `reviewed: false` |
| `src/app-layer/ai/rag/retrieve.ts` | `keywordPrefixLength`, a measurement-only option; absent, the keyword branch calls `keywordTerms(query)` as before |
| `tests/unit/eval-retrieval-recall.test.ts` | Both datasets checked alike; the holdout held apart from the 44; review status; the suite's wiring |
| `tests/unit/rag-retrieve.test.ts` | The default path is byte-identical; the option reaches the keyword branch |

## Local measurement (not production)

This was measured on a local Postgres 16 scratch database with the 44 GLOBAL passages and no embeddings (the database
from `2026-12-18-rag-keyword-tokens.md`). The sweep ran keyword-only, and the positive control passed. The 44-question
rows match that note's table exactly, so the sweep reproduces the earlier measurement. The holdout figures are
UNREVIEWED.

| keyword-only, recall@1 / @3 / @5 | dev (44, reviewed) | holdout (80, drafts) |
|---|---|---|
| prefix 4 | 0.705 / 0.932 / 0.977 | 0.675 / 0.913 / 0.975 |
| **prefix 5** | 0.659 / 0.955 / 1.000 | 0.675 / 0.875 / 0.988 |
| prefix 6 | 0.568 / 0.909 / 1.000 | 0.613 / 0.888 / 0.988 |
| prefix 7 | 0.568 / 0.886 / 1.000 | 0.575 / 0.850 / 0.950 |
| none | 0.432 / 0.773 / 0.909 | 0.513 / 0.775 / 0.863 |

On the holdout, five letters ties four on recall@1 and wins recall@5. It loses recall@3 to four letters (0.875 against
0.913). At five letters, recall@3 falls from 0.955 on the dev set to 0.875 on the holdout, while recall@1 does not
fall. The production run is still to come, and the review of the labels.

## Decisions

- **A measurement option on `retrieve()`, not a second retrieval.** A copy of the keyword query in the eval would
  measure the copy. The option is spread into the call only when the eval names a length. Absent, the call is
  `keywordTerms(query)` exactly, and a unit test holds the absent path byte-identical to naming the production length.
  No product caller passes it.
- **Reviewed means every case is reviewed.** `datasetReviewed` is true only when the dataset has cases and every case's
  `reviewStatus` starts with "reviewed". One draft case makes the whole dataset's figures unreviewed, and so does an
  empty dataset. The top-level free-text status is for a reader; the per-case field decides.
- **The overlap check uses the keyword branch's own terms at a five-letter prefix.** These are the words retrieval
  matches on, cut so that a copy which only changes word endings or adds a stop word still counts as a copy. The check
  fails at a Jaccard overlap of 0.5 or more against any dev question, and also on an exact match after normalisation.
  The real data peaks at 0.38. A dev question with its endings and filler changed scores well above 0.5, and the test
  carries it as the negative case. One drafted question scored 0.50 and was reworded.
- **3 or 4 questions per topic.** 80 questions over 22 topics: 14 topics have 4, and 8 have 3 (the register check,
  NDMI, NDRE, GNDVI, EVI, the barley BBCH scale, barley harvest and maize harvest, where the passage holds less to ask
  about). Counting cross-topic labels, each bg passage is labelled 3 to 6 times.
- **The holdout is a second suite, not a second mode of the first.** Its baseline entry and summary row stand
  apart, so a delta is never taken between the two sets.
- **The sweep prints figures and nothing else.** No question, passage, id or error message is printed, because a
  connection error can quote a host. The application's own logs share stdout, so the usage line filters on `"suite"`.
