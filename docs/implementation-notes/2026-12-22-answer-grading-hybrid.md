# 2026-12-22 — Answer grading with vectors on (A4.H closed)

## Design

This is a measurement, not code. The reasoning roadmap's A4.H gate stayed open until answer quality had been
measured with the vector branch on, as production now runs it.

Both arms ran under the same conditions:
- **Setup:**
  - The answer path was `askKnowledgeBase` with production's answer model and judge, graded three ways by
    `scripts/ai/eval/answer-grading.ts`: agrees with the reference, every claim supported by its sources, cites a
    labelled passage.
  - The questions were the 44 reviewed questions and the 80-question reviewed holdout, at keyword prefix 5 (shipped).
- **Scratch only:** the runs used scratch containers on the production VM, on their own network:
  - Postgres from the production database image, seeded from the image's own GLOBAL corpus;
  - Redis;
  - for the hybrid arm, TEI serving `intfloat/multilingual-e5-base` at production's image digest and model revision,
    with the e5 query and passage prefixes.

  Nothing in the production stack was touched. Every scratch container, network and file was removed afterwards. The
  production TEI stayed healthy with no restart, and readyz answered 200.

The first hybrid run came out below the keyword-only figures of 2026-12-19. The owner chose to check whether the gap
was noise before closing A4.H. A second keyword-only run and a second hybrid run were therefore made, one after the
other, from one script, each arm in a fresh scratch database. The keyword-only arm refuses to run if its container
can see an embedding backend.

| Arm | 44 questions | 80 holdout | All 124 |
|---|---|---|---|
| Keyword-only, run 1 (2026-12-19) | 42 | 73 | 115 |
| Keyword-only, run 2 | 41 | 71 | 112 |
| Hybrid, run 1 | 39 | 70 | 109 |
| Hybrid, run 2 | 43 | 69 | 112 |

## Files

| File | Role |
|---|---|
| `docs/reasoning/ROADMAP.md` | The A4 paragraph: the four runs and the reading; A4 done |
| `docs/reasoning/Review.csv` | A4.H: LATER to PASS, the figures and the remaining risk |

## Decisions

- **The rule was fixed before the second runs were read.** A real gap means every hybrid run trails every
  keyword-only run by more than either arm's own spread. On the 44 the arms overlap. On the holdout, hybrid trails
  by 1 to 4 questions against a keyword-only spread of 2. So no difference is shown. That is not a finding that there
  is none: two runs per arm and one judge model cannot rule out a difference of a few holdout questions.
- **Why vectors stay on.** They raise recall@1 and @3 (0.659 to 0.864 and 0.955 to 1.000 on the 44), and answers
  show no measurable change. The owner chose self-hosted embeddings on 2026-12-21; nothing here argues for
  reversing it.
- **What the misses are.** Every miss but one, across the four runs, fails on support: a claim its sources do not
  carry. Agreement misses at most two answers a run, and every answer cites a labelled passage. The misses point at
  the answer model adding to its sources rather than at retrieval.
- **Fallbacks.** Each hybrid run logged one fallback to keyword-only (the 3 s query-embedding deadline) over 124
  questions on a 1-CPU scratch TEI.
- **Correction, 2026-12-24: the cache.** The grader could read answers from the response cache, and this note does not
  record whether the scratch Redis was emptied between runs. Some second-run answers may therefore be first-run
  answers, which would make the spread inside an arm look smaller than it is. The grader now never reads or writes
  that cache.
