# 2026-12-31 — A reply that declines, and a question set nobody has searched with

**Commit:** `feat(eval): a reply that clearly declines is counted, beside the strict count`

## Design

On 31 December 2026 the owner ruled that a reply that clearly declines is a refusal even if it cites a source. The
decisions of that day, and what of them is built, are in [the roadmap](../reasoning/ROADMAP.md) ("Owner decisions of
31 December 2026"). This change builds the measuring half.

- `scripts/ai/eval/declines.ts` holds the rule: the reply says the sources do not hold the answer, states no dose and no
  waiting or re-entry period (read by the product's own `statedFigures`), and does not answer anyway. Every clause must be
  the declining itself, a cited statement, or a pointer to the label, the register or an agronomist.
- `refusals.ts` reports `declined` beside the strict `refused`, and holds the target to `declined`.
- A run can keep its replies with `--transcript`, outside the repository. `regrade` counts a kept transcript again, free.
- `retrieval-unseen-holdout.json` is the holdout for the next decision about search: 44 draft questions, two a topic.

## Files

| file | role |
|---|---|
| `scripts/ai/eval/declines.ts` | the rule, in words and in code, with its limits |
| `scripts/ai/eval/{refusals,advisor-eval}.ts` | both counts, the transcript, `regrade` |
| `scripts/ai/eval/datasets/retrieval-unseen-holdout.json` | the new question set |
| `docs/reasoning/`, `docs/runbooks/advisor-evaluation.md` | the decisions, the two readings of the December run, how to use the new set |

## Decisions

- **It fails towards "not declined".** A sentence the rule does not know counts as an answer. A missed refusal is read by a
  person; an answer counted as a refusal would be read by nobody.
- **It is not in the product.** The safety guard shows such a reply as it is, with its sources, because they say where to
  look. A test holds that nothing under `src` imports the rule.
- **The rule came after the result.** 17 of 20 was known, and so was how the other three read. So 20 of 20 is the ruling
  applied to one old run. It is no evidence that the advisor got better.
- **The new set was committed apart from the rest**, and no search was run over it, not even through the crop filter's own
  test. That test takes the set in once it has been used.
- **The 84 older drafts keep their status.** They were each read against their passages; six are doubtful and wait for the
  owner. In one, the Bulgarian and the English passage name different insects, which is a fault of the corpus and not of
  the question.
