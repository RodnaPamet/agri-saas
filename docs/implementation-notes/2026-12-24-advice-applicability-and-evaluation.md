# 2026-12-24 — Whose crop, whose article, and measuring the advisor

Completes the parts of roadmap steps A4 and A5 that a completeness audit found
partly met: which passages may ground an answer, what happens to an archived
article, and how the advisor is measured.

## Design

**A passage about another crop never grounds an answer.** The vector search
always finds something, and a passage on wheat rust sits very near a question on
maize rust. `ai/rag/applicability.ts` reads the crop, growth stage and oblast a
question names, and the ones a passage is tagged with, with one recogniser.
`retrieve()` leaves out a passage tagged only for other crops, stages or oblasts
before it ranks. A passage without a tag applies to everything, and a question
that names no crop searches everything, as before.

Tags are free text, so each is read three ways: it covers the crop asked, it
plainly names other crops, or it names no crop we know. A tag for a group counts
as its crops ("Есенници", "Окопни", "Полски култури"). A passage whose tags are
ALL unknown (a variety, a topic) is treated as untagged; beside a known crop an
unknown tag changes nothing.

**A withdrawn article cannot be cited.** Two locks, because either alone leaves
a gap:

```
write   the passages change in the SAME transaction as the article
        (syncArticleChunks): archived → deleted, republished → rewritten
read    CITABLE_SQL: shared passages, or an article that is PUBLISHED now
job     reindex-knowledge-article only adds the vectors, so losing it costs
        search by meaning for up to an hour, never an old text
```

The write half also locks the article's row. A reindex job that read the article
before a publish committed would otherwise write the old passages back after it;
with the lock it waits, then reads the new text.

**How the search ran is known.** `/knowledge/ask` returns `searchMode`
(`hybrid` or `keyword`), the answer's log line carries it with the number of
sources, the outcome, the intent and the time, and every evaluation records it.
A keyword answer used to look like any other. Tokens and cost are not in that
line: they are in `AiUsageEvent` under `rag-answer`.

**The refusal stays English.** The prompt asks for the language of the question,
and for one fixed English sentence when the sources hold no answer. It says that
sentence is the exception, and `isNoSourcesAnswer` also accepts its plain
Bulgarian translations. Unrecognised, a translated refusal was shown as an
answer with every rejected passage as its source.

**Useful / Not useful.** Two buttons under an answer record one usage event. It
is personal data like every other usage event: a `UsageEvent` row with the
person, the farm and the time, kept 90 days. It holds no question, answer or
source, and there is no new table. The question is asked only while the tap would
be recorded (`usage.events` on for this person): a farmer is never thanked for an
answer that was dropped.

**Measuring.** One command, `npm run eval:advisor`, with a page,
`docs/runbooks/advisor-evaluation.md`. Each run writes one JSON record.

| Part | What it does |
|---|---|
| `arms.ts` | Names what is compared: the shipped search, the filter off, another language bonus, another stem length, Bulgarian preferred |
| `refusals.ts` | 20 questions without an answer, through `askAdvisor` |
| `answer-grading.ts` | The judge sees only the passages the answer CITES |
| `spend.ts` | Stops before the question that could pass the limit |
| `run-record.ts` | One record per run; claims the transcript file before anything is paid for |
| `bootstrap.ts` | Won, lost and a 95% interval for two runs over the same questions |
| `farm-retrieval.ts` | An invented farm's articles: found, not in the way, not shown without consent |
| `grading-sheet.ts` | Two blinded sheets in different orders, and how far two people agree |

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/rag/{applicability,retrieve}.ts` | The filter; which rows may be cited |
| `src/app-layer/services/knowledge-chunks.ts` | An article's passages, in the article's transaction |
| `src/app-layer/usecases/{knowledge,rag,agronomy-advisor}.ts` | Callers, `searchMode`, the log line |
| `src/app-layer/jobs/{embed-chunks,reindex-knowledge-article}.ts` | Vectors only, and only for articles |
| `src/app/t/[tenantSlug]/(app)/knowledge/KnowledgeAskModal.tsx` | The two buttons |
| `scripts/ai/eval/**`, `docs/reasoning/runs/` | The evaluation and its records |

`scripts/rag/ingest-tenant.ts` is removed: it wrote passages no article owned,
which the read check would refuse. `answer-grading-run.ts` became the `answers`
command.

## Decisions

- **The filter is code, not SQL.** Crop names in the corpus and in farm tags are
  free text in two languages. One tested recogniser for both sides beats a list
  of `ILIKE`s that depends on how the database folds Cyrillic.
- **An unknown tag does not hide an article.** The first version kept such a
  passage out of every question naming a crop, and nothing told the farm. Now
  only a tag that plainly names other crops does. For that, tags (not questions)
  are also read for crops the shared library says nothing about, such as apples.
- **A pest named after a crop is not that crop.** "Памукова нощенка" lives on
  maize and tomatoes. Only fixed species names are listed: "wheat aphids" still
  asks about wheat.
- **A count after "фаза" is not a stage.** Leaves, centimetres and days are
  refused whole. When it is unclear, nothing is narrowed.
- **A paid run keeps what it bought.** The transcript is claimed first and saved
  after each answer, and the record is written even when a set throws.
- **No re-ranker over topic relations.** The roadmap allowed one if the search
  missed. With vectors on, every question's passage was already in the first
  three on both sets (2026-12-22), so there is nothing for one to win.
- **The language bonus is unchanged.** Changing it needs the embedder. The sweep
  and a set of conflict pairs are ready.
- **The CI floors are unchanged.** The filter raised the keyword figures, but a
  floor is what must never be lost, and one corpus edit moves these by a few.
- **The 80-question set is no longer called a holdout.** Two decisions were made
  on it. A new 44-question set takes its place, to be run once per decision. It
  asks new questions about the same passages, so it says nothing about a
  document the corpus does not hold.
- **The judge is stricter than before.** It used to see every passage found, so
  a claim could pass on a passage the answer never pointed at. Older figures for
  support and for passing do not compare.
- **New questions are drafts.** Claude wrote them. The files, the output and the
  records say `UNREVIEWED` until the owner has read them.
- **The spending stop reserves the worst case**, not an average: a run ends under
  its limit even when the last question retries on every model.

## Measured, by keyword only

2026-12-25, a scratch database, the records in `docs/reasoning/runs/`. Hybrid
search was not measured. Questions whose passage came first / in the first three
/ in the first five:

| Set | Filter off | Shipped | First place: won, lost, 95% interval |
|---|---|---|---|
| dev, 44 | 29 / 42 / 44 | 34 / 43 / 44 | 5, 0, +2 to +20 points |
| dev2, 80 | 54 / 70 / 79 | 56 / 76 / 80 | 2, 0, 0 to +6 points |
| fresh, 44 (draft) | 31 / 40 / 44 | 32 / 42 / 44 | 1, 0, 0 to +7 points |
| English, 20 (draft) | 14 / 19 / 20 | 16 / 19 / 20 | not compared |

The filter lost no question for first place on any Bulgarian set. In the first
three it won 1, 6 and 2 and lost none.

The records were made before the review widened the tag groups, the pest names
and the leaf counts. Both versions read all 244 dataset questions and their tags
the same way, so these figures still describe what ships. The final review of 25
December added crop words («жито», «кукуруз», «лози»): the passages open to every
labelled question are again the same, and so are the passages themselves.

- **Stem length.** Four letters against the shipped five: 36 to 34 on dev, 58 to
  56 on dev2, intervals of -5 to +14 and -5 to +10 points around it. No
  difference shown. Six letters is behind on both (30 and 51), also within the
  interval. Five stays.
- **English with Bulgarian passages preferred**, as the live route asks it: 15 /
  18 / 20 against 16 / 19 / 20 (draft).
- **A farm's own articles** (draft): 11 / 12 / 12 of 12, none returned while
  withheld. Beside them, one of the 44 shared questions falls out of the first
  five.

## Merged onto the stock and assistant work

This work and the evaluation work beside it (`2026-12-24-evals-and-docs.md`) were written before main gained the
stock changes, the harvest traces that follow the stock, and the assistant's prepared forms. Two things were merged
by meaning rather than by line:

- **The trace log line.** `traceLot` now also reads whether a harvest's inputs were cut and whether the fields were,
  so `lot trace cut` is written after those reads and carries them. The new `lot traced` line stays right after the
  walk, because it measures the walk alone. Each trace writes one of each at most.
- **The rendered-test floor** counts both sides' suites.

Callers checked against the changed functions:

| Function | Callers | What the change means for them |
|---|---|---|
| `retrieve()` | `askKnowledgeBase`, `getFieldBriefing`, `askAgronomyAdvisor` | The briefing names its crop itself and keeps its stricter filter; its query names no stage or oblast, so nothing else narrows. The third is run by the evaluation only |
| `askKnowledgeBase` | `askAdvisor`, the evaluation | `searchMode` is optional |
| `askAdvisor` | `POST /knowledge/ask`, the evaluation | The route returns `searchMode` |
| `syncArticleChunks` | publish, archive, restore, edit, the reindex job | Nothing else changes an article after it is created. The two importers added published articles and wrote no passages; since 25 December 2026 the demo guides' importer writes them, and the hourly sweep writes those of earlier ones |
| `completeWithRouting` | every AI text feature, the assistant and its prepared forms included | Only an optional callback, which only the evaluation passes |
| `sanitizeUntrusted` | the assistant, the advisor, the news and scheme jobs | A comment changed, no code |

The assistant answers from its own tools and the speech service only turns speech into text, so neither calls
retrieval. The shipped search and the filter-off arm were measured again on the merged code, keyword-only, on both
reviewed sets and the English one: every question had the same rank as in the committed record. The revision those records name is this work's own branch
before it was merged into one commit. That commit (`a4bc7b097`) was never pushed, so it cannot be checked out. The
keyword runs cost nothing: record them once more on the merged commit after the merge.

## What is not done here

No model was called and no embedder was available, so these are ready to run and
have no figures yet: the 20 refusals, the 20 English answers, grading against
cited passages, the language bonus, and everything in `hybrid` mode. The two
people's grading needs the two people.

The fresh set of 44 was run once, by keyword alone, on 25 December 2026, for the crop filter (the table above). It
has informed a decision, so the next decision about search needs a new set.

## Risk assessment

- **The filter hides a passage that was wanted.** It acts only when a question
  names a crop, stage or oblast plainly AND the passage is tagged for others
  only. The effect is a refusal, not a wrong answer. A farm that tags an article
  too narrowly will not have it found for other crops, which is what the tag says.
- **An unknown tag lets another crop's article through.** The list of other crops
  cannot be complete, and a misspelt crop is unknown. The passage is then judged
  as an untagged one always was: by similarity and by the model reading it.
- **A new crop word is read wrongly.** "Ръжда" (rust) contains "ръж" (rye). The
  recogniser has near misses in its test, and a new word needs one.
- **The article's save now also writes its passages.** That is one delete and
  one bulk insert more in the transaction, bounded by the article's size. No
  model or embedder is called there.
- **The new `searchMode` field** is an addition; clients that ignore it work.

## Rollback

No migration. Reverting the commit restores the previous behaviour, and stored
passages stay valid for the older code. If only the filter must go, make
`retrieve()` skip it (the `applicability: false` measurement option is that
path). Articles archived meanwhile have no passages, which the older code reads
correctly.
