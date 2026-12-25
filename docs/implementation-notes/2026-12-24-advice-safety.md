# 2026-12-24 — Advice safety: the fallback works again, and a dose must be in a cited passage

## Design

Self-hosted vectors went live on 2026-12-21. The vector branch has no
similarity floor: for any question it returns the nearest passages. Three things
had quietly relied on "nothing found" being possible.

- **The safe fallback could not fire.** It needed zero sources. The shared corpus
  holds no dose on purpose, so the ordinary dose question ended in the model's
  fixed English sentence «I don't have that in my sources.», shown to the farmer
  above a list of unrelated citations, with no refusal in the audit trail.
- **Nothing checked a dose.** An answer with a figure of its own was shown above
  real sources and read as sourced.
- **The dashboard briefing named sources for any crop.** A canola farm was told
  its briefing rested on the agronomy desk's notes, which say nothing about canola.

```
question ─ classifyAdvisoryIntent (Bulgarian, English, Bulgarian in Latin letters)
         └ askKnowledgeBase ─ retrieve ─ model
              the model's fixed refusal → { NO_SOURCES_ANSWER, sources: [], notInSources }
         └ guardKnowledgeAnswer (pure)
              no answer      + high stakes → safe fallback   no-sources | not-in-sources
              no answer      + general     → no sources (the app's own empty state)
              high stakes, or a dose / waiting period stated:
                 cites none of its sources → safe fallback   uncited
                 a figure in no cited passage → safe fallback unsupported-figure
              otherwise the answer, as written
         └ AI_ADVISORY_REFUSED, naming the reason
```

**The support check** (`answer-support.ts`) reads amounts (number, range or
words, with a volume or mass unit and what it is per), solution strengths and
lengths of time from the answer and from the passages it cites, and compares
VALUES: 0,3 л/дка, 300 мл/дка and 3 l/ha are one rate, as are 30 г/м² and 30
кг/дка, while 3 л/ха does not support 3 л/дка. Spoons, drops, tablets, cups and
sachets count as amounts. Growth stages, temperatures, moisture and dates are not
looked at. A figure it cannot read is supported only by the same words in a
passage, and so is a unit with an unknown word before it («триесе дни») in a
sentence about a rate or a waiting period. A citation may be a range, `[1-3]`.

**Widened on 25 December 2026** (final review; see
[2026-12-25-final-review.md](2026-12-25-final-review.md)). The count of an area is
read on either side of the amount and in words («На десет декара са нужни 300 мл» is
30 мл/дка). An ар, a tank, a tree, a tonne of seed are things to be per. «50 кубика»,
«20% карбамид», «1:100» and lb are figures. «Изчаквателен период», «карентен срок»,
"waiting period" and «берете 7 дни след пръскането» are waiting periods, and a length
of time is supported only by one for the same purpose. One that does not say what it is
for («7 дни.») is for what the question asked.

**The classifier** now lets the product stand between the words («Колко глифозат
да сложа на декар?»), and stops reading yield, seed, rain, price, fuel and lease
questions as doses or rules. A rate in millilitres or litres per area is a dose
whatever else is in the text, and «преди сеитба», «след дъжд» or "for a high yield"
say when or why, so they cancel nothing. Both directions are tables in its test.

**The briefing** asks `retrieve()` for passages about its crop (`cropNames`,
applied in SQL in both branches before the cut to three), and its text is filtered
for doses: an action is dropped, a sentence is cut, and there is no card when the
headline or the whole summary prescribes. The farm's own yield may stay.

## Files

| file | role |
|---|---|
| `src/app-layer/ai/safety/answer-support.ts` | new: figures in an answer against the cited passages |
| `src/app-layer/ai/safety/knowledge-guard.ts` | when the fallback replaces an answer, and why |
| `src/app-layer/ai/safety/classify-intent.ts` | the wider and narrower patterns, the Latin-letter pass |
| `src/app-layer/ai/safety/prescriptions.ts` | `statesDose` (yields let through), shared pieces exported |
| `src/app-layer/ai/safety/disclaimer.ts` | Bulgarian copy for Bulgarian typed in Latin letters |
| `src/app-layer/ai/rag/build-context.ts` | `isNoSourcesAnswer`, moved from the grading script |
| `src/app-layer/usecases/rag.ts` | the model's refusal carries no sources |
| `src/app-layer/usecases/agronomy-advisor.ts` | one audit detail per refusal reason |
| `src/app/api/t/[tenantSlug]/knowledge/ask/route.ts`, `src/lib/feature-flag-keys.ts` | always the advisor; the flag retired |
| `src/app-layer/ai/rag/retrieve.ts` | `cropNames` |
| `src/app-layer/usecases/satellite-briefing.ts`, `src/app-layer/ai/field-briefing.ts` | crop names, cache key v2; the dose filter |

## Decisions

- **Dose answers are checked against the cited passages** (owner, 2026-12-24).
  This changes the 2026-12-13 rule that a grounded answer is never altered. It is
  still never EDITED: it is shown as written or replaced whole.
- **`ai.advisor-routing` is retired** (owner). Off, by hand or through
  `FEATURE_FLAGS_FORCE_OFF`, it left the answers on and took away the disclaimer
  and the fallback. The production row becomes one more in `orphanRows` and
  changes nothing; it can be deleted from the console at leisure.
- **`intent` is raised when a general question's answer is refused** for a dose or
  a waiting period of its own. Both clients decide whether to show the fallback by
  `intent` and empty `sources`, so this reaches the phone with no release.
- **`intent` and `disclaimer` stay optional in the spec** though they are always
  sent. Making them required changes the phone's generated types; that belongs to a
  change made with the phone.
- **The passage must say per what.** «Опаковка от 300 мл» does not support 300
  мл/дка. The strict reading refuses an answer now and then; the lenient one
  accepts a tenfold overdose.
- **A yield is recognised by the words beside it**, and only when nothing in the
  sentence is applied to a field: «За по-висок добив са нужни 20 кг/дка» is a dose.
- **Rain is litres per square metre and nothing else.** The first version let any
  amount per m² through as rain, so «30 г/м² амониева селитра» and a tenfold
  «90 г/м²» were never checked. Grams, kilograms and millilitres per m² are doses.
- **Registered, legal and banned are asked OF a thing whose name is on no list.** So
  the classifier lists what else a farm registers or asks the law about (land,
  varieties, machines, animals, people, stubble burning) instead of listing brands.
  A question it does not foresee gets the label advice, the cheaper mistake.
- **No pattern may read one character two ways.** The yield pattern counted «:» and
  «,» both as a gap and as part of a word, and forty colons after «Добив» held the
  web process for forty seconds. Words are now split on spaces alone, the product
  name pattern is bounded, and a test times every check on long runs of separators.
- **The crop filter is SQL, not a filter over the results.** Three barley passages
  can win a wheat query; dropping them afterwards would leave a wheat farm with none.
- **A farm's own article with no crop tag counts when it names the crop** in its
  text or title. An untagged shared passage (the satellite guide) does not.

## What it does not do

- It does not check that a passage's figure is for the product or crop asked about.
- A dose in a unit that is not listed («две кофи») is not seen.
- «Берете след 7 дни.» is read as a waiting period when the answer or the question
  speaks of a treatment or a waiting period. In an answer to any other question it is
  not. Read otherwise, «Прибира се 40 дни след изкласяване» would be refused.
- A sentence that says its time of something else («действа 7 дни», «обхождайте на 7
  дни») is not held to the waiting period that was asked for.
- A respray interval alone is not checked when the question is an ordinary one.
- A total («общо 600 мл») is refused when neither the question nor the sentence says
  for how many decares, even when it is right.
- A quantity question about a brand with no unit, in a sentence that is otherwise
  about price or seed («Цената е висока, колко Фалкон на декар?»), is still
  `general`. Its answer goes through the same check.
- A ratio of tank mixes in unusual wording can still be missed. The disclaimer is on
  every answer either way.

## Risk assessment

- **Too many refusals.** The new failure is a correct cited answer replaced by «follow
  the label». Limited by checking only amounts and times, and by converting units.
  Measured offline: none of the 44 shared passages and none of the 124 reviewed
  reference answers states a dose or a waiting period, so none is refused for a
  figure. It is visible: every refusal is an audit row with its reason.
- **A refusal costs what the answer cost.** The check runs after the model call.
- **Nothing is stored or migrated**, and no provider is called by any of it.
- **Clients.** The response is the same shape with two members that were already in
  it. The briefing payload is unchanged; its cache key moved to v2 so a briefing made
  before the deploy does not keep naming sources about another crop.

## Rollback plan

Revert the commit and deploy; there is no schema or data to undo, and v1 and v2
briefing cache entries expire within six hours. A revert brings the flag back into
the code, and the row still in the table then applies again, so the route returns to
its state before this change. If only the support check proves too strict, remove the
`checkAnswerSupport` call in `guardKnowledgeAnswer`: the rest stands without it.
