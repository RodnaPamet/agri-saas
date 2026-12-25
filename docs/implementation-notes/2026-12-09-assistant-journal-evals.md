# 2026-12-09 — Assistant journal fixes and evals (#3467)

## Design

A farmer typed a complete spray in plain Bulgarian four times (18 Nov – 6 Dec)
and never got a filled ДНЕВНИК form. Read from the farm's assistant turns, the
causes were all in what the MODEL received, which is why no stubbed-model test
could see them:

1. `PHONE_RE` (`src/lib/security/ai-redaction.ts`) matched `10.11.2026`, so
   every DD.MM.YYYY date reached the model as `[PHONE_n]`. Dates are now set
   aside before the phone matcher runs and restored after.
2. Nothing told the model today's date, so «11.11» became 2024 and a masked
   date was invented. `todayContext` adds it after the cached prefix.
3. `MAX_WINDOW_TURNS = 6` dropped the opening request off a run of short
   answers. Now 12 turns, 12 000 characters.
4. The treatment tool's description now says to ask only for what `missing`
   lists, to keep the product name as written, that «10 мл» means per decare,
   and that dates are day-first.
5. Found by the first eval run: «царевицата» (with the article) matched no crop.
   `cropOf` strips Bulgarian definite endings.

The prompt assembly moved out of the stream route into
`src/app-layer/ai/assistant/prompt.ts` (`buildAssistantMessages`), and history
trimming into `boundWindow`. Both exist so the evals send EXACTLY what
production sends.

The evals (`tests/evals/assistant-journal.test.ts`) run the real prompt, the
real window, `runToolLoop` and `completeWithRouting` (so real redaction and the
real model), with only the parcels (a synthetic farm) and the DB-backed gates
stubbed. Each case is a real request, word for word, and is scored on the
draft: kind, date, product, dose, unit, parcels, target. Asking for something
the record does not need (rig, registration number, per hectare) also fails.

## Files

| File | Role |
|---|---|
| `src/lib/security/ai-redaction.ts` | dates kept out of the phone redaction |
| `src/app-layer/ai/assistant/prompt.ts` | the production messages, plus today |
| `src/app/api/t/[tenantSlug]/assistant/stream/route.ts` | calls `buildAssistantMessages` |
| `src/app-layer/usecases/assistant-conversation.ts` | 12-turn window, pure `boundWindow` |
| `src/app-layer/ai/assistant/tools.ts` | treatment tool guidance |
| `src/app-layer/ai/assistant/place.ts` | `cropOf`, article-tolerant crop match |
| `tests/evals/assistant-journal.test.ts` | the live evals |
| `.github/workflows/assistant-evals.yml` | nightly, on dispatch, on assistant PRs |

## Decisions

- **inflect's pattern, scaled down.** inflect runs Inspect nightly in GitHub
  Actions against a booted app, with a dedicated key and a budget. Its harness
  is built around its own agent engines, so it could not be pointed at this
  assistant; the parts that transfer are the dedicated key, the skip-without-key
  first step, the budget, and running in Actions rather than on the VM.
- **A jest file, not a script.** It reuses `makeRequestContext`, `jest.mock`
  for the gates, and the repo's runner; it skips itself without
  `AGRENT_EVAL_ANTHROPIC_KEY`, so it sits harmlessly in the normal suite.
- **Not a required check.** A model's answer varies run to run, so one red run
  is a reason to look; two nights running is a regression.
- **First run, 2026-12-09, with the fixes:** 5 of 6 passed, including all four
  real failures. The sixth found cause 5 above.

## 2026-12-25: every action, and when it runs (#3904)

The cases now cover the forms, pages and corrections of the action list, plus
misspelled Bulgarian, instructions planted in a listing or a pasted message,
and somebody who may only look. About eighty in all.

They run weekly and on demand, before an assistant release, and no longer on
every PR.

**No live run has happened yet.** The `AGRENT_EVAL_ANTHROPIC_KEY` secret has
never been set, so every green run so far means "did not run". The first run
after it is set is the baseline.
