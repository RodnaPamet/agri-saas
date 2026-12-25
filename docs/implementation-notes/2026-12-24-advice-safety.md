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

**Rebuilt on general rules on 25 December 2026** (third look). Each earlier look added
wordings to lists, and the next one found more. Labels are tables and headings, not
sentences, and a farmer's words cannot be listed. So the check now works in three steps:

- `label-text.ts` turns a label, a table or an answer into plain sentences. A unit in
  a heading («Доза, мл/дка: 80–100») moves to the number under it. A table row becomes
  «heading: cell». Every line of a list is a sentence of its own.
- `dose-figures.ts` and `time-figures.ts` read the figures. The defaults are the
  strict ones. A per cent is a strength unless the words beside it say it is
  something else. An amount that names no basis is per what the QUESTION asked:
  decare, litres of water, a sprayer, a tree. Water or spray mix never supports a
  dose. In a text about a treatment, a harvest or an entry beside a length of time is
  a waiting period, however the two are joined.
- `answer-support.ts` compares. The two ends of a range must come from one range or
  from single figures, unless the answer says what it depends on. A maximum number of
  treatments, «удвоете дозата», «няма карантинен срок», «веднага» and «щом изсъхне»
  are claims too, and need a passage. That holds for harvest and grazing as well.
  Only grain, hay, soil or dew that dries is left alone.

A sentence is cut into one part for each length of time, so a respray interval no
longer supports a wrong waiting period in the same line, and an ordinary summary of a
label (dose, interval, waiting period) is no longer refused. A right «Не, 10 дни не са
достатъчни» may repeat the farmer's own number beside a supported period.
`waiting-words.ts` holds the words of a waiting period once, for the classifier, this
check and the filter over hints.

**Repaired after a fourth look, 25 December 2026.** What changed:

- One unit with no number is a length: «след седмица», «след ден-два», "in a week".
- A short answer in per cent may leave its thing to the question. «Над 50 %.» to «При
  каква влажност да пръскам?» is checked against every per cent in the passage,
  moisture and cover included. When the question asks for a dose or a strength, those
  still support nothing.
- A maximum number of treatments is checked also when the question says «използвам»,
  «прилага» or "use". Fertiliser and water are left out.
- Walking, playing and letting animals out are ways of going in. «Безопасно ли е» and
  «трябва ли да чакам» are ways of asking.
- «На литър» and "per litre of water" mean one litre of water. «За 100 л 1% бордолезов
  разтвор» means a hundred.
- «дка» may be written dka, dca or daa.
- A bare number takes the unit that the question asks for by name («колко мл», «колко
  дни»), also when the question has no word for a dose.
- A column headed «КС, дни» and a table with no outer bars are read.

**The classifier** now lets the product stand between the words («Колко глифозат
да сложа на декар?»), and stops reading yield, seed, rain, price, fuel and lease
questions as doses or rules. A rate in millilitres or litres per area is a dose
whatever else is in the text, and «преди сеитба», «след дъжд» or "for a high yield"
say when or why, so they cancel nothing. Both directions are tables in its test.
Since the third look a harvest or an entry, a treatment, and a «кога» or a «мога ли» in
one question make it a waiting-period question, in any order. «След жътва» and «след
дъжд» only say when a treatment is done, and are left out.

**The briefing** asks `retrieve()` for passages about its crop (`cropNames`,
applied in SQL in both branches before the cut to three), and its text is filtered
for doses: an action is dropped, a sentence is cut, and there is no card when the
headline or the whole summary prescribes. The farm's own yield may stay.

## Files

| file | role |
|---|---|
| `src/app-layer/ai/safety/answer-support.ts` | new: figures in an answer against the cited passages |
| `src/app-layer/ai/safety/label-text.ts` | labels, tables and lists as plain sentences |
| `src/app-layer/ai/safety/dose-figures.ts`, `time-figures.ts`, `figures.ts` | what a sentence states: doses, lengths of time, and what both share |
| `src/app-layer/ai/safety/waiting-words.ts` | the words of a waiting period, once |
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
- **The strict reading is safe because both sides are read by the same rules.** A wide
  reading refuses mostly answers that add something. That is why a per cent or a harvest
  beside a time is taken for a claim first. The two sides differ in one thing: an answer
  that does not say what an amount is per takes it from the question, and a passage does
  not. So a passage repeated word for word can still be refused, when it leaves that out.
- **All the units are read in one pass.** One pass per unit made 4,000 characters of
  label text take 135 ms for one passage and 627 ms for five. It is now about 12 and
  60 ms. A test times twenty kinds of text.
- **The crop filter is SQL, not a filter over the results.** Three barley passages
  can win a wheat query; dropping them afterwards would leave a wheat farm with none.
- **A farm's own article with no crop tag counts when it names the crop** in its
  text or title. An untagged shared passage (the satellite guide) does not.

## What it does not do

- It does not check that a passage's figure is for the product or crop asked about.
- A dose in a unit that is not listed («две кофи») is not seen.
- A bare number («Дозата е 600», «7.») is seen only when the question names the unit or
  asks how many treatments. «15.» to «Колко Карате на литър?» is not seen.
- A wait in years, by the calendar or the clock («на 4 юни», «след уикенда», «вечерта»),
  or with no time in it («Да.», «Не, няма нужда», «Да, след измиване»), is not seen.
- Ways of going in are a list of verbs. Another verb («мога ли да работя в
  оранжерията») is not seen as a question about entry.
- A dose worked out from a rate and a spray volume or from a strength, and the sum of two
  rates, are refused, right or wrong.
- A range over two figures that a passage gives one by one («20 дни … 40 дни» as «20–40
  дни») is accepted. Over two ranges it is not.
- «1.500 л» is read as a litre and a half. «1.500 мл» is 1500 ml.
- What a per cent may be of, when it is not a strength, is a fixed list. One it does
  not foresee is taken for a strength, and refused unless a passage has the figure.
- A strength in an answer that names no treatment («бор 1 %» in an answer about leaf
  feeding) is not checked.
- One table is read per passage, with its header row. A table with no outer bars is read
  only while it still has its line breaks. A table made in the article editor
  is stored cell by cell (`rag/chunk.ts`), so its numbers do not meet their headings.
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
- Treating sick animals before grazing and feeding bees after spraying are classed as
  waiting-period questions. A cited right answer is still shown. With no source the
  farmer gets the label advice.
- The first answer checked in a new process takes about one second, while the patterns
  are compiled. That happens once per deploy. Later answers take milliseconds. Artificial
  text of 4,000 characters («не 1:100» over and over) can take 200 ms.
- A ratio of tank mixes in unusual wording can still be missed. The disclaimer is on
  every answer either way.

## Risk assessment

- **Too many refusals.** The new failure is a correct cited answer replaced by «follow
  the label». Limited by checking only amounts and times, and by converting units.
  Measured offline: none of the 44 shared passages and none of the 124 reviewed
  reference answers states a dose or a waiting period, so none is refused for a
  figure. After the third look and again after the fourth the comparison was run
  offline over all 144 reference answers and over the sentences of the shared passages
  and the growing guides (330 in the last run): none is refused, before or after.
  The reference answers name what a per cent is of, so they did not show that short
  answers in per cent were refused. The tests now hold those. It is visible: every refusal is an audit row with
  its reason.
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
