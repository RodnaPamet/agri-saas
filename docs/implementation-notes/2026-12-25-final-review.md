# 2026-12-25 — Final review: 28 faults found after everything had passed, and repaired

**Commit:** `fix(ai): a dose is read with its count, and no article loses text`

## Design

Agents reviewed the merged reasoning work and the pull request on top of it, and
ran each fault they reported. 28 were confirmed: 19 about AI and documents, 9
about stock and audit. All are repaired in one pull request.

### AI and documents

**A dose is read together with what it is counted for.** The check asked for an
area right after the amount. «На 10 декара са нужни 300 мл» puts it before, so the
ten was lost and the passage "supported" 300 мл/дка, ten times too much, while the
right 30 мл/дка was refused. Now every amount is tied to the nearest thing it is per:

```
amount ─ what it is per ─┬ area      1 дка, "десет декара", 0,1 дка for an ар, ha, acre, m²
   │                     ├ water     100 л вода
   │                     ├ mass      a tonne of seed
   │                     └ a thing   tank, tree, plant … or the same unknown word
   └ count on either side, digits or words        rate = amount / count
```

- An amount with no "per" of its own takes the area its answer names, else the one
  the question names. When the passage counts an area and the answer leaves it out,
  the answer is refused.
- An unknown "per" («на леха») is kept as the word it is, and only the same word
  in the passage supports it. It used to be dropped.
- «50 кубика», «20% карбамид», «с 2%», «двупроцентов», «0,3 на сто», «1:100», «едно към
  сто», «1 част и 100 части», packets per area, ppm and lb are read. Humidity and
  germination percentages are not strengths.

**A waiting period is read under its ordinary names**: «изчаквателен период»,
«карентен срок», «срок до жътва», "harvest interval", «берете 7 дни след пръскането»,
«между пръскането и беритбата», "do not apply within 7 days of harvest". And a length of
time says what it is for, so «повторете след 7 дни» no longer supports «карантинният
срок е 7 дни», nor the reverse. What it is for is taken from the first that says so:

1. its own clause («интервал 10-14 дни» is the next treatment; «10 дни след жътва» is
   counted from the harvest, so it is no waiting period);
2. the clause before it, for a label's row («срок: пшеница – 28 дни; ечемик – 35 дни»);
3. the sentence, then the neighbouring one, when that names the period and no length;
4. the question. «7 дни.» to «Какъв е карантинният срок?» is a waiting period.

The passage and the answer are read by the same rules, except that a passage is always
read as if it spoke of a treatment, and only the answer looks at the question.

**A total is for the farmer's own area.** «Общо 600 мл» to «Имам 10 декара…» is 60
мл/дка. With no area said anywhere it is refused.

**Questions.** «Може ли да се смесят …», «Съвместими ли са …», «колко се слага»,
«норма на … за», spoons, «позволен ли е» and others are now recognised as mixing,
dose or permission questions, so they get the label advice and a refusal row. «Норма
на …», "rate of …" and "combined with …" say nothing alone (protein, wages, a printer),
so there a capital letter, a product word or an active ingredient's ending decides.

**Crops and stages.** «Жито» is wheat, «кукуруз» maize, and the tags «Лози», "Vines"
and «Ечемици» are known. A question listing several growth stages keeps them all.

**No text of an article is dropped.** An article with no block tags (Markdown) was
one passage, cut at 4,000 characters. It now divides at blank lines. A block over the
limit becomes several passages, ending at a sentence, else at a word. «Под <5 °C или
над >25 °C» also lost its middle, because anything between `<` and `>` was read as a tag. Now only a tag HTML has is
one, so «a<b, c>d» and «<https://…>» stay too.

**Every published article has passages.** The demo guides were inserted without any,
so no question found them. `importKnowledge` now writes the article, its version and
its passages in one transaction.

**Articles already published are repaired by themselves.** The hourly
`embed-chunks-sweep` starts with `runKnowledgeResync`: at most 100 articles a run, on
an install with or without an embedding service. It finds a published article with no
passages, or with a passage of exactly 4,000 characters, which is where the old code
cut. Nobody has to do anything, with two exceptions, both of which need the article
published again: a Markdown article under 4,000 characters keeps its single passage,
which holds all its text and is only coarser; and one that used `<` and `>` as signs
keeps the gap.

**Comparing runs.** `eval:advisor compare` prints the search each run used. When
either changed from vectors to words part way, it claims no difference.

**Documents.** The 44 newer questions are recorded as used (once, by keyword alone,
on 25 December 2026, unreviewed); the next search decision needs a new set. The
review's citation of "rule 4", the claim that every gate had passed with no reviewer,
the trace's rollback, the revision that cannot be fetched and four pronouns are
corrected where they stood.

### Stock and audit

Repaired in the same pull request, by parallel work:

- A harvest saved with a product that no longer exists kept the entry and silently
  dropped the stock. It is refused.
- A stocked harvest edited to Planned, or to another type, left its lot and its yield
  standing. The lot has to be withdrawn first.
- The `HARVEST_LINEAGE_UPDATED` audit row named lots that had not changed. It names
  the ones that did.
- An ordinary offline edit and a harvest edit of one entry conflicted with each other
  when they were sent.
- Two overlapping edits of one harvest left wrong season labels on its links.
- Correcting a harvest's date did not move the yield record made from it.
- Clearing the pre-filled field on a harvest edit was ignored without a word.
- At 360 px the «Оттеглена» badge pushed the quantity out of its row.
- The explanation of links, in both languages, left out a harvest whose source lots a
  person named.

## What was measured

Offline, with no model, the checks were run before and after over 144 reference
answers (124 Bulgarian, 20 English drafts), their questions, and 344 sentences of the
shared texts and guides.

| | Before | After |
|---|---|---|
| Reference answers refused | 0 | 0 |
| Sentences of the shared texts refused as an answer citing their passage | 0 | 0 |
| Labelled passages excluded, four question sets | 0 | 0 |
| Passages the shared corpus and the guides divide into | the same, byte for byte | |

Nine readings changed. One question with no answer in the corpus became a dose
question, which it is. One is now read as being about vines. Seven sentences of the
shared texts that speak of a waiting period are now left out of the photo hint, the
warning explanation and the dashboard briefing, as those naming a «карантинен срок»
already were. So no keyword figure moved and none was measured again.

A second review the same day found nine more faults in these repairs, most of them about
waiting periods. After those were repaired the same comparison was run again, each
sentence also as the answer to a question about the waiting period, the harvest after
spraying and the dose. Nothing was refused, no other reading changed, and the passages
are still the same.

The unit test pairs every source wording with every answer wording: count before or
after the amount, digits or words, на / за / per, a right and a wrong rate, 2,934
pairs.

## Files

| file | role |
|---|---|
| `src/app-layer/ai/safety/answer-support.ts`, `prescriptions.ts` | counts, "per", strengths, what a time is for |
| `src/app-layer/ai/safety/classify-intent.ts`, `knowledge-guard.ts` | wider questions; the question reaches the check |
| `src/app-layer/ai/rag/applicability.ts` | crop words, tags, stage lists |
| `src/app-layer/ai/rag/chunk.ts` | divides, never drops |
| `src/app-layer/jobs/reindex-knowledge-article.ts`, `executor-registry.ts` | the hourly repair |
| `scripts/import-knowledge.ts` | guides with their passages, in one transaction |
| `scripts/ai/eval/{advisor-eval,run-record}.ts` | no difference over a mixed run |

## Decisions

- **A bare amount is not refused for being bare.** «Дозата е 300 мл» beside «300 мл/дка»
  says nothing false. It is refused only when the passage counts its area.
- **The passage limit is 3,999, one under the old one**, so that a passage of exactly
  4,000 characters always means "cut by the old code". That is the whole marker: no
  column, no migration, and an article once repaired is not found again.
- **The repair is a step of an existing job**, not a new one: what it writes needs
  vectors, and the same run makes them. One article failing stops neither the others
  nor the sweep.
- **«Жита» narrows nothing alone.** In a question naming another crop it keeps the
  cereals; read as wheat, it would hide barley.
- **A harvest or entry word needs a treatment beside it** to make a waiting period.
  «Прибира се 40 дни след изкласяване» is not one.

## Risk assessment

- **More answers refused.** Wider reading means more figures to support. Nothing in
  the offline set is refused, but the live model's wording is not measured (A4.H).
  Every refusal is an audit row naming its reason.
- **The demo guides start to be found** on farms that have them, beside the shared
  library, which covers the same crops in more depth. Until the sweep has embedded
  them they are found by words only.
- **First sweep after the deploy** rewrites up to 100 articles and then embeds them.
  The embedding is the ordinary budgeted path.
- **Speed.** The checks take a few milliseconds on an ordinary answer. A test runs
  every pattern over long runs of separators and number words.

## Rollback

No migration. Revert the commit and deploy: the older code reads the passages written
since, and nothing has to be undone. The sweep's repair alone goes by removing the
`runKnowledgeResync` call in the executor.
