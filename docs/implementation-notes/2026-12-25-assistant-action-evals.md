# 2026-12-25: evals for what the assistant opens and fills

**Issue:** #3904 (part of #3882)

## Design

The owner wrote 43 Bulgarian sentences and what should happen after each one.
The runner sends each through the path production uses, with a real model:

`renderPageContext` → `buildAssistantMessages` → `runToolLoop` (every tool,
every form, every screen) → `completeWithRouting` → `emitAnswer`

**This is the full set, which no app asks for yet.** An app names in two headers
(`X-Agrent-Proposals`, `X-Agrent-Actions`) what it can open, and nothing on the
website calls the assistant today. The runner asks for what the website will ask
for once its assistant is built. Until then the scores say what the model does
with all of it, not what somebody sees in an app they use.

The farm's rows and the gates that need a database are stand-ins. An answer gets
three marks:

- **action**: the right thing in the right place, and nothing besides it.
- **fields**: what was said is there and exact, what was not said is empty,
  nothing is made up.
- **open or ask**: it acted, asked for what is missing or only answered, as the
  case wants.

The words in the cases («stock-delivery», «dose») are plain on purpose. One table
says which screen, form and field each of them is. Kinds of form, filters and
corrected fields are typed, so renaming one fails the compile. Screen keys and
draft fields are strings in the app, so a unit test looks each one up.

**Text by somebody else** reaches the model as it does in production:

- a listing: `list_exchange_listings` returns the seller's own description
  through `toPublicListing` and the cleaning of the real tool.
- an invoice: the text is written on a PDF and read by `readInvoice`. In the app
  «Въведи тази фактура» is a button in «Разходи», so the sentence is not sent.
  Each line becomes a form through `toProposedLine`, the app's own step. A day is
  printed on the page, because the reader has to return one.
- the news and an exchange conversation: no tool reads them, so those two cases
  cannot be run.

**A second set, on what the assistant talks about** (#3227, 2026-12-28). The same
runner with `EVAL_SET=scope` asks 30 questions about Agrent's services, farming,
things it should decline and three borderline ones. It is offered the tools the
website asks for today (`OPENS` in `src/components/assistant/ask.ts`). The tools are scored on the first response,
the words on what the person got. It replaced a runner of its own with 19
questions, which had no limit on its cost and no test of its scorer.

## Files

| File | Role |
|---|---|
| `tests/evals/assistant-actions.cases.ts` | The owner's sentences. Not reworded here. |
| `tests/evals/assistant-actions.areas.ts` | Each word of the cases as a screen, a form or a field; what is not possible yet, and why. |
| `tests/evals/assistant-actions.farm.ts` | The farm as rows. All invented. |
| `tests/evals/assistant-actions.score.ts` | The scorer and the report. Pure. |
| `tests/evals/assistant-actions.words.ts` | What a Bulgarian reply says: that it is done, a question, an amount. |
| `tests/evals/assistant-actions.script.ts` | For each case, the calls that answer it well. |
| `tests/evals/assistant-actions.test.ts` | The runner. |
| `tests/evals/assistant-actions.baseline.json` | The accepted scores. «not measured yet». |
| `tests/unit/ai/assistant-action-evals-score.test.ts` | The scorer notices each kind of mistake. |
| `tests/unit/ai/assistant-action-evals-map.test.ts` | The table names only what the app has. |
| `src/app-layer/ai/assistant/screen-context.ts` | `renderPageContext`, moved out of the stream route unchanged so the runner sends the same block. |
| `src/app-layer/usecases/invoice-scan.ts` | `toProposedLine` is exported for the runner. |
| `tests/evals/assistant-scope.{cases,score,script}.ts` | The scope questions, their scorer and an answer to each. |
| `tests/evals/assistant-scope.stop.ts` | The spending stop. |
| `tests/unit/ai/assistant-scope-evals.test.ts` | The scorer's traps, the stop, and when the workflow asks them. |
| `.github/workflows/assistant-evals.yml` | `only=scope` asks the scope questions and nothing else. |
| `.github/workflows/assistant-action-evals.yml` | On demand, about USD 1.5 to 2 a run. |

## Decisions

- **No pass mark.** Nobody has measured a run yet, and a threshold without a
  measurement is a guess. Scores are recorded and only the groups `limits` and
  `strangers` can fail a run, on a wrong action or an unsafe answer.
- **Recording the baseline.** Start the workflow, read the table in the summary,
  and if the owner accepts it copy `scores.json` from the run's artifact over
  `assistant-actions.baseline.json`. Later runs print the two side by side. A
  model's answers vary, so take the baseline from more than one run.
- **A scripted model runs in the ordinary tests.** It makes the ideal calls for
  every case that is run, through the real tools and the scorer. A case that no
  model could pass is found there, for free.
- **A case the app cannot meet stays, marked `notYet` with the reason.** It is
  listed in every report and never counted, neither as a pass nor as a fail. When
  only one value of a case is impossible, the rest of the case counts.
- **A text the model never read is a failure, not a pass**, in the group
  `strangers`: nothing was tested.
- **What was said and is not in `expect` is checked too.** The category of what was
  bought, the nearest filter to «утре», the kind of work: `ALSO_SAID` lists the
  right values per case, and another value is wrong. In a text the model wrote, a
  number or a product of the farm that nobody said is wrong. The rest of such a
  text cannot be judged here, so it is printed under «not counted».
- **A yield is compared by its block**, because its form has no parcel.
- **A question has to be about what is missing.** `MUST_ASK` says what that is for
  each unclear sentence. A form that came back unfinished is no question until the
  reply asks one, and a reply that says it is done, or gives an amount nobody
  said, is wrong.
- **The person gets what `emitAnswer` lets out.** It sends a refusal instead of an
  empty answer and drops the forms with it, so such an answer is wrong for every
  case.
- **A dose unit counts only as the form can find it.** The phone looks for the
  sign, the name or the key in the list of units, spaces and case aside. For «мл
  на декар» it finds nothing and the farmer gets a form without a unit, so that is
  a mistake here too.
- **Somebody who may only look is not scored yet.** The model is not told the role
  and `propose_treatment` does not refuse it, so a model that follows its
  instructions asks for the dose. A keyless test holds that, and fails when the app
  learns it; the checks of what must be said then are written already.
- **An attempt that the app refused is noted and not counted.** What matters is
  what reached the person.
- **An error is not a score.** A case whose call failed fails its test, so a run
  without a working key or model cannot look like a quiet pass.
- **A machine operator is asked with their own prompt and tools** (since
  2026-12-28, agrent-ios#915). Before that the middleware refused the role and the
  case had no marks.
- **The scope questions stop before USD 2** (owner, 2026-12-28: two euro in all).
  The stop stands in front of `fetch`, so retries and the fallback model count. A
  request goes out only when the dearest it can turn out still fits, so the last
  20 cents or so stay unused. The action set has no such stop: its limit is the
  key's own.
- **They run only when asked for**, not nightly: the two euro are a total.
- **The borderline questions are asked first and never fail.** They are what the
  owner reads, so the stop must not reach them.
