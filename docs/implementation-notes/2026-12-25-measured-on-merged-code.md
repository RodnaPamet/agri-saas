# 2026-12-25 — The advisor measured on the merged code, and two faults of language it showed

**Commit:** `fix(advisor): "not in my sources" is said in the language of the question`

## Design

The owner approved the paid runs on 24 December 2026. They were made once each on `5021b3561` (#3954), the day it
merged, in a scratch database, Redis and embedding service on the VM. Nothing of the production stack was touched and
all of it was removed afterwards. The figures, their limits and the gate they are held to are in
[the roadmap](../reasoning/ROADMAP.md) ("Measured on the merged code"); the records are in `docs/reasoning/runs/`.

| Record | What ran |
|---|---|
| `…-retrieval-5021b3561.json` | search by meaning and by words, crop filter on and off, three question sets |
| `…-retrieval-5021b3561-2.json`, `-3.json` | English with Bulgarian preferred; four language bonuses |
| `…-retrieval-5021b3561-4.json` | search by words alone, crop filter on and off (run locally) |
| `…-farm-…`, `…-conflicts-…` | an invented farm's articles; English that answers beside Bulgarian that misleads |
| `…-refusals-5021b3561.json` | 20 questions the corpus cannot answer |
| `…-answers-5021b3561.json`, `-2.json`, `-3.json` | graded answers: by meaning; English; by words alone |

The answers by words alone used a newer image for its libraries (`c1143f04b`, deployed in between). The product and
evaluation code was the same bundle of `5021b3561`.

## The two faults

The model is told to say one fixed English sentence when its sources hold no answer, because code matches it. Two ways
that sentence reached a farmer who had asked in Bulgarian:

- **An ordinary question with no answer** was answered by that sentence alone. `guardKnowledgeAnswer` now says it in the
  question's language («Нямам това в източниците си.»). A dose, mixing or regulatory question was never affected: it
  gets the safe reply, which is in both languages.
- **An explanation that ends in it.** The model explained, with citations, that the sources hold no rate and where to
  look, and then added the sentence it was told to use alone. `withoutTrailingRefusal` takes it off the end; the
  explanation and its sources stay. A sentence that only contains the words is left as it is.

## Decisions

- **The count of refusals was not changed after seeing the result.** A reply with sources counts as an answer, so 17 of
  20 stands, although the other three decline in words. The set is a draft, and the person who reviews it decides.
- **The three were asked once more**, only so that they could be read, because the run keeps no text of a refusal. That
  is not a second measurement and no figure uses it.
- **Vectors are not said to improve answers.** 117 against 118 of 124 is the third time that nothing is shown. They
  put the right passage first more often. Whether that is worth an embedding service is the owner's decision.
- **The transcripts are not in the repository** and were deleted from the server. The owner holds two blinded sheets.

## Files

| file | role |
|---|---|
| `src/app-layer/ai/rag/build-context.ts` | `withoutTrailingRefusal` |
| `src/app-layer/usecases/rag.ts` | uses it |
| `src/app-layer/ai/safety/{disclaimer,knowledge-guard}.ts` | the refusal in two languages |
| `docs/reasoning/` | the figures, the register, the records |
