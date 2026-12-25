# 2026-12-25 — The advisor measured on the merged code, and the faults it showed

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

## The faults

The model is told to say one fixed English sentence when its sources hold no answer, because code matches it. Two ways
that sentence reached a farmer who had asked in Bulgarian:

- **A question with no answer, read as an ordinary one,** was answered by that sentence alone. `guardKnowledgeAnswer` now
  says it in the question's language («Нямам това в източниците си.»).
- **An explanation that ends in it.** The model explained, with citations, that the sources hold no rate and where to
  look, and then added the sentence it was told to use alone. `sayTrailingRefusalAs` says it in Bulgarian. The first
  repair took the sentence away; a reviewer showed that it can be the only thing that says a dose is not known, so it
  is translated and never removed. A sentence that only contains the words is left as it is.

**Two of the 20 were read as ordinary questions and were not.** «Каква концентрация делтаметрин се ползва…» is a dose
and «Глифозат с амониев сулфат – съвместими ли са…» is a mix, so both got the plain sentence and not the advice to read
the label and ask БАБХ. `classifyAdvisoryIntent` reads both now: a concentration of a named active ingredient, and
«съвместими ли са» after the names.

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
| `src/app-layer/ai/rag/build-context.ts` | `sayTrailingRefusalAs`; a text over 200 characters is never read as a bare refusal |
| `src/app-layer/ai/safety/classify-intent.ts` | the two wordings |
| `src/app-layer/ai/safety/{disclaimer,knowledge-guard}.ts` | the refusal in two languages, and where it is said |
| `docs/reasoning/` | the figures, the register, the records |
