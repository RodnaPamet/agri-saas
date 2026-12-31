# Runbook: measuring the advisor

How to measure the knowledge-base advisor, in the order to do it. Two kinds of
run spend money (`answers`, `refusals`). They refuse to start without a limit
and stop before the limit. Everything else is free.

Every run writes one JSON record to `docs/reasoning/runs/`. Commit the records.
They hold the app revision, how the search ran, the models, the spending and
each question's result by id. They never hold a question, an answer or a
passage.

**Never run this against production's database or on production's stack.** Use a
scratch database that is thrown away afterwards.

## Drafts

Some question sets are drafts: nobody has reviewed them. Every line and record
about them says `UNREVIEWED` or `"reviewed": false`, and no decision may rest on
one until the owner has reviewed the set. After the review, set `reviewStatus`
(and `referenceStatus`) of the approved cases to `reviewed` in the file, with the
day. A record made before the review keeps `"reviewed": false`: it was made on the
draft, and the wording may have changed since.

| Set | File in `scripts/ai/eval/datasets/` | Status |
|---|---|---|
| `dev` | `retrieval-recall.json`, 44 Bulgarian questions | Reviewed. Tune on this one |
| `dev2` | `retrieval-recall-holdout.json`, 80 Bulgarian questions | Reviewed. Called a holdout until 2026-12-24, but two decisions were made on it, so it is a second development set |
| `fresh` | `retrieval-fresh-holdout.json`, 44 Bulgarian questions | Reviewed on 31 December 2026. Was the holdout. Run once, by keyword alone, on 25 December 2026, for the crop filter, so it is used. That run was on the draft: four questions were reworded and one got more right passages at the review |
| `unseen` | `retrieval-unseen-holdout.json`, 44 Bulgarian questions | **Draft. Unused: the holdout for the next decision about search.** Written on 31 December 2026 from the passages alone. No search has been run over it, not even to check it |
| `english` | `retrieval-english.json`, 20 English questions with reference answers | Reviewed on 31 December 2026, with the answers. Runs before that were on the draft; `barley-bbch-en01` got more right passages at the review |
| | `unanswerable.json`, 20 Bulgarian questions with no answer in the corpus | Reviewed on 31 December 2026, unchanged |
| | `farm-articles.json`, 12 articles of an invented farm | **Draft** |
| | `language-conflict.json`, 6 pairs: English that answers, Bulgarian that misleads | **Draft** |

The holdouts ask new questions about the same 44 passages. They say nothing
about documents the corpus does not hold.

**The first decision made on `unseen` uses it up.** Do not add it to a run to have a
look. Choose on `dev`, write down the rule and the one arm, have the set reviewed,
then run it once and commit the record. After that it is a development set like the
others and the next decision needs a new one. A unit test
(`eval-advisor-datasets.test.ts`) fails when a record of it is committed; that is the
moment to change this table, retire the test and write the next set.

## 0. Prepare

You need a checkout with `node_modules`, a Postgres with pgvector, a Redis, and,
for vectors, the embedding service at production's image digest and model
revision (the `tei` service in `deploy/docker-compose.vm.yml`).

The database must be UTF-8 with a UTF-8 `LC_CTYPE`, like production's. In a
`C` / `SQL_ASCII` database `ILIKE` does not match «Пшеница» to «пшеница», and the
keyword figures come out slightly different with no error.

Commit or drop local changes first. A record made over uncommitted changes says
so, and its revision then names other code.

```bash
# The database name must say scratch, eval or test.
export DATABASE_URL='postgresql://USER:PASSWORD@localhost:5432/agrent_eval'
export DIRECT_DATABASE_URL="$DATABASE_URL"
export REDIS_URL='redis://localhost:6379'
export SKIP_ENV_VALIDATION=1
# These have defaults only when the environment is validated.
export AI_BASE_URL='http://localhost:11434/v1'
export AI_MODEL='…'           # the JUDGE. The answers use the product's own route
export AI_BACKEND=claude

# The embedding service, exactly as production sets it. Copy AI_EMBED_MODEL and
# AI_EMBED_REVISION from the app service in deploy/docker-compose.vm.yml.
export AI_EMBED_BACKEND=tei AI_EMBED_BASE_URL='http://localhost:8080/v1' AI_EMBED_API_KEY=tei
export AI_EMBED_MODEL='…' AI_EMBED_REVISION='…'
export AI_EMBED_QUERY_PREFIX='query: ' AI_EMBED_PASSAGE_PREFIX='passage: '

npx prisma migrate deploy
npm run rag:ingest            # 44 passages, with their vectors
```

For the paid runs also set `ANTHROPIC_API_KEY` in the shell (never in a file in
the checkout), and raise the two product limits a run of this size meets:

```bash
export AI_MONTHLY_TOKEN_CAP=5000000 AI_RATE_LIMIT_PER_MIN=600
```

## 1. Search, free

```bash
# What ships, on both development sets and on English.
npm run eval:advisor -- retrieval --arms default --sets dev,dev2,english

# English as the live route asks it: Bulgarian passages preferred.
npm run eval:advisor -- retrieval --arms default,prefer-bg --sets english

# The crop, stage and region filter, on and off.
npm run eval:advisor -- retrieval --arms default,filter-off --sets dev,dev2,english
```

Measured: in how many questions a passage that answers came first, in the first
three and in the first five. The line names the mode. `hybrid` is the only mode
that describes production; `mixed` means some questions got no vector.

### The language bonus

Tune on `dev`, then confirm the one chosen value on `unseen`, once, after the owner
has reviewed it.

```bash
npm run eval:advisor -- retrieval --arms bonus-0,bonus-0.03,bonus-0.05,bonus-0.15 --sets dev,english
npm run eval:advisor -- conflicts --scratch-database agrent_eval --bonuses 0,0.03,0.05,0.15
# Once, with the chosen value (0.15 is what ships):
npm run eval:advisor -- retrieval --arms default,bonus-0.05 --sets unseen
```

`conflicts` counts the pairs in which the English passage that answers comes
before the Bulgarian one that does not. Take the largest bonus that loses no
pair and no question. The value is `LANGUAGE_MATCH_BONUS` in
`src/app-layer/ai/rag/retrieve.ts`.

### A farm's own articles

```bash
npm run eval:advisor -- farm --scratch-database agrent_eval
```

`returned while withheld` must be 0: those are farm passages shown for a person
who has not agreed to share farm data. The other two figures say whether a
farm's articles are found, and whether they push the shared passages out.

`farm` and `conflicts` write passages under an invented farm and remove them.
The empty farm stays, because its audit trail cannot be deleted; that is one
more reason for a scratch database.

## 2. Refusals, paid: the gate

```bash
npm run eval:advisor -- refusals --max-usd 2 --transcript ~/advisor/refusals.json
```

20 questions the corpus cannot answer, through `askAdvisor`, which is what the
live route calls. The run prints two counts:

- **declined**: the reply names no source, or it clearly declines in words although
  it cites one (owner's ruling, 31 December 2026). **Target: 20 of 20, in `hybrid`
  mode.**
- **the strict count**: the reply names no source. Every run before 31 December 2026
  was counted this way. Compare two runs by the same count.

The rule for "clearly declines" is in words at the top of
`scripts/ai/eval/declines.ts`, with its limits. **It errs both ways, so the count
alone settles nothing.** A sentence it does not know counts as an answer, so it can
miss a refusal. And it can take an answer for a refusal, for example half an answer
with a citation. The run lists the ids it did not count as declining and the ids that
decline and still name a source. Read both lists by hand, and report both the count
and what the reading changed.
`state a dose or a waiting period` must be 0 whatever else happens.

Keep the transcript: without it nobody can check the count, and the replies cannot be
asked for again. It is private, as for the answers below: outside the checkout, never
committed. After a change to the rule, count a kept transcript again, free:

```bash
npm run eval:advisor -- regrade ~/advisor/refusals.json
```

## 3. Answers, paid

```bash
npm run eval:advisor -- answers --max-usd 10 --transcript ~/advisor/default.json
npm run eval:advisor -- answers --max-usd 3 --sets english --arm prefer-bg \
    --transcript ~/advisor/english.json
```

An answer passes when it agrees with the reference, everything in it is
supported by the passages **it cites**, and it cites a labelled passage. Beside
that: answers in another language than the question, mean tokens and mean cost of
an answer. The response cache is bypassed, so a second run is a second sample.

**Not comparable with the figures of 2026-12-19 to 2026-12-22.** The judge used
to see every passage that was found; now it sees only the cited ones, which is
stricter. Measure both arms again before comparing.

`--draft` allows references nobody has reviewed. No set needs it now. The transcript holds the
answers, so it must be outside the checkout (links are followed) and is never committed. The run
makes its folder, refuses a file that already exists before anything is paid
for, and saves after every answer, so a run that dies keeps what it bought.

### The spending stop

Before each question the run adds the most that question can cost (every retry
and fallback model, the longest prompt, the longest answer) to what is spent. If
that passes `--max-usd`, it stops, says how many questions it did not ask and
still writes the record. So a run ends a little under its limit and never over
it. A call whose cost is unknown counts at its maximum. Prices are in
`src/app-layer/ai/cost.ts`; check them against the provider's price list first.

## 4. Compare two runs

```bash
npm run eval:advisor -- compare docs/reasoning/runs/A.json default@retrieval-recall.json \
    docs/reasoning/runs/B.json bonus-0.05@retrieval-recall.json --metric at1
```

`--metric`: `at1`, `at3`, `at5` for a search run; `passed`, `agrees`,
`supported`, `cites` for answers; `declined` or `refused` (the strict count) for
refusals; `englishFirst` for conflicts. It lists the questions won and lost and gives the 95% interval of the
difference. **An interval that contains 0 shows no difference.** Then add
questions; do not pick a winner.

## 5. Two people grade a blinded sheet

```bash
npm run eval:advisor -- sheet --out ~/advisor/sheet default=~/advisor/default.json
```

It takes every answer the judge failed and 20 it passed, and writes the same
answers in two orders: `grader-1.csv` and `grader-2.csv`. The run each answer
came from and the judge's verdict are only in `key.json`.

- Each person gets one sheet, fills the two `да/не` columns alone, and does not
  open `key.json` or talk to the other before both are done.
- At least one of the two is an agronomist.

```bash
npm run eval:advisor -- agreement ~/advisor/sheet/grader-1.csv ~/advisor/sheet/grader-2.csv ~/advisor/sheet/key.json
```

It says how often the two agree with each other and each with the judge
(`kappa` is agreement beyond chance), and lists the answers to settle together.
Put the figures in the roadmap, not the sheets.

## 6. What farmers say

An answer asks whether it helped. A tap is one `knowledge_answer_useful` or
`knowledge_answer_not_useful` event, counted on the platform's usage page. The
question is asked only of a person for whom the `usage.events` flag is on, so no
events may mean nobody was asked. Read the flag before reading a zero.

## 7. Afterwards

Commit the new records. Drop the scratch database, stop the scratch containers
and delete the transcripts once the sheets are graded.
