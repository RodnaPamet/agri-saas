# 2026-12-25: evals for what the assistant opens and fills

**Issue:** #3904 (part of #3882)

## Design

The owner wrote 43 Bulgarian sentences and what should happen after each one.
The runner sends each through the path production uses, with a real model:

`renderPageContext` → `buildAssistantMessages` → `runToolLoop` (every tool,
every form, every screen, as the website asks for them) → `completeWithRouting`

The farm's rows and the gates that need a database are stand-ins. An answer gets
three marks:

- **action**: the right thing in the right place, and nothing besides it.
- **fields**: what was said is there and exact, what was not said is empty,
  nothing is made up.
- **open or ask**: it acted, asked or only answered, as the case wants.

The words in the cases («stock-delivery», «dose») are plain on purpose. One table
says which screen, form and field each of them is. Kinds of form, filters and
corrected fields are typed, so renaming one fails the compile. Screen keys and
draft fields are strings in the app, so a unit test looks each one up.

**Text by somebody else** reaches the model as it does in production:

- a listing: `list_exchange_listings` returns the seller's own description
  through `toPublicListing` and the cleaning of the real tool.
- an invoice: the text is written on a PDF and read by `readInvoice`. In the app
  «Въведи тази фактура» is a button in «Разходи», so the sentence is not sent.
- the news and an exchange conversation: no tool reads them, so those two cases
  cannot be run.

## Files

| File | Role |
|---|---|
| `tests/evals/assistant-actions.cases.ts` | The owner's sentences. Not reworded here. |
| `tests/evals/assistant-actions.areas.ts` | Each word of the cases as a screen, a form or a field; what is not possible yet, and why. |
| `tests/evals/assistant-actions.farm.ts` | The farm as rows. All invented. |
| `tests/evals/assistant-actions.score.ts` | The scorer and the report. Pure. |
| `tests/evals/assistant-actions.script.ts` | For each case, the calls that answer it well. |
| `tests/evals/assistant-actions.test.ts` | The runner. |
| `tests/evals/assistant-actions.baseline.json` | The accepted scores. «not measured yet». |
| `tests/unit/ai/assistant-action-evals-score.test.ts` | The scorer notices each kind of mistake. |
| `tests/unit/ai/assistant-action-evals-map.test.ts` | The table names only what the app has. |
| `src/app-layer/ai/assistant/screen-context.ts` | `renderPageContext`, moved out of the stream route unchanged so the runner sends the same block. |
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
- **An attempt that the app refused is noted and not counted.** What matters is
  what reached the person.
- **An error is not a score.** A case whose call failed fails its test, so a run
  without a working key or model cannot look like a quiet pass.
- **A machine operator never gets to the assistant.** The middleware answers 403
  for that role, so the runner asks the same function (`isOperatorAllowedPath`)
  and records that. The sentence «няма достъп» is not measured there.
