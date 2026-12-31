# 2026-12-31 — A reply that declines, and a question set nobody has searched with

**Commit:** `feat(eval): a reply that clearly declines is counted, beside the strict count`

## Design

On 31 December 2026 the owner ruled that a reply that clearly declines is a refusal even if it cites a source. The
decisions of that day, and what of them is built, are in [the roadmap](../reasoning/ROADMAP.md) ("Owner decisions of
31 December 2026"). This change builds the measuring half.

- `scripts/ai/eval/declines.ts` holds the rule: the reply says the sources do not hold the answer, states no dose and no
  waiting or re-entry period (read by the product's own `statedFigures`), and does not answer anyway. Every clause must be
  the declining itself, a cited statement, an instruction to look at the label or the register or to ask an agronomist, or
  what kind of thing is written there. Naming the register is not enough: «БАБХ го забрани» is an answer.
- `refusals.ts` reports `declined` beside the strict `refused`, and holds the target to `declined`.
- A run can keep its replies with `--transcript`, outside the repository. `regrade` counts a kept transcript again, free.
- `retrieval-unseen-holdout.json` is the holdout for the next decision about search: 44 draft questions, two a topic.

## Files

| file | role |
|---|---|
| `scripts/ai/eval/declines.ts` | the rule, in words and in code, with its limits |
| `scripts/ai/eval/{refusals,advisor-eval}.ts` | both counts, the transcript, `regrade` |
| `scripts/ai/eval/datasets/retrieval-unseen-holdout.json` | the new question set |
| `scripts/ai/eval/run-record.ts` | a transcript is refused inside the repository through a link too |
| `scripts/ai/eval/datasets/{retrieval-fresh-holdout,retrieval-english,unanswerable}.json` | the 84 questions, reviewed |
| `scripts/rag/corpus.ts` | the English wheat passage names the right insect |
| `docs/reasoning/`, `docs/runbooks/advisor-evaluation.md` | the decisions, the two readings of the December run, how to use the new set |

## Decisions

- **It errs both ways, and a person reads both lists.** A sentence the rule does not know counts as an answer. But half an answer
  with a citation, or an answer inside the clause that sends the farmer to an agronomist, reads as declining. The first version
  accepted any clause that named the register, the label or БАБХ, so «БАБХ го забрани» passed; an independent reading found it.
- **The stricter rule reads two of the three December replies as declining, and it was not bent to read the third.** That one has
  a general sentence with no citation. A reader sees that it declines. That is what the reading by hand is for.
- **It is not in the product.** The safety guard shows such a reply as it is, with its sources, because they say where to
  look. A test holds that nothing under `src` imports the rule.
- **The rule came after the result.** 17 of 20 was known, and so was how the other three read. So 20 of 20 is the ruling
  applied to one old run. It is no evidence that the advisor got better.
- **The new set was committed apart from the rest**, and no search was run over it, not even through the crop filter's own
  test. That test takes the set in once it has been used.
- **The 84 older drafts are reviewed.** The assistant read each against its passages and brought six to the owner, who ruled on
  them and approved all 84. The records of 25 December were made on the drafts and keep `reviewed: false`.
- **The corpus was wrong in one place.** The Bulgarian wheat passage names «житен бегач» and the English one named the leaf
  beetle. The owner ruled for the first. Production serves the old English text until the corpus is seeded again there, which is
  an open step for the operator; the owner is asked first.
