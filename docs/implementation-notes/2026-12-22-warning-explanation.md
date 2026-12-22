# 2026-12-22 — «Обясни» beside a block's warning

**Commit:** see the PR that adds `src/app-layer/ai/warning-explainer.ts` (Fixes #3773).

The agronomy copilot was a background job that wrote an explanation for every
new weather signal and sent a second notification. It never ran in production
(it needed `OPENROUTER_API_KEY`), had no screen, and would have sent farm data
to a provider without asking anyone. The owner chose, 2026-12-22: make it work,
as a button on the warning.

## Design

```
block page → SmartDefaultsBanner
   spray UNSUITABLE / disease HIGH → «Обясни»
        │ useAiConsentGate().ensure()
        ▼
POST /locations/{id}/warning-explanation  { kind }
   assertAiConsent → loadTodaysWarnings (the verdict the page shows)
        → crop (quoted as data) + the days the verdict was judged on
          (tomorrow's forecast labelled) + the suitable spray hours + the warning
        → completeWithRouting('warning-explanation', { cacheIf: accepted })
        → statesPrescription drops amounts / waiting periods / products;
          no Russian; spray hours named; one corrected retry, else 503
```

## Decisions

- **The client sends only the kind.** The server works the warning out again, so
  a warning the block does not have is refused (`WARNING_NOT_ACTIVE`).
- **What leaves the server** is the crop, the weather and the warning. Not the
  block's name, place or any person. `tests/unit/warning-explanation.test.ts`
  pins the prompt. The consent text is unchanged (owner's ruling).
- **Nothing is written to the farm's records.** An ACCEPTED answer stays in the
  router's response cache for up to an hour. `completeWithRouting` used to
  cache before the caller checked the answer, so two refusals answered every
  press for an hour from the cache; `cacheIf` (new on `AiCompleteOptions`)
  keeps refused answers out and ignores one already there.
- **Doses are matched by unit, not vocabulary** (screening of #3787). The
  question classifier missed «200 мл на 100 л вода», «0,3% разтвор», «80
  см3/дка» and dropped «Дозата няма да стигне до листата». Weather needs мм,
  л/м², km/h, °C and % humidity, none a volume or mass, so a number beside a
  volume or mass unit is refused, as are a percentage solution, waiting periods
  and product names with a formulation code. The photo hint keeps the
  classifier as well, so it is never less strict.
- **The days sent are the days judged.** The disease verdict counts tomorrow's
  forecast when it is stored; the first version dropped that day and told the
  model no forecast was given, so a HIGH resting on tomorrow was explained from
  days that did not support it.
- **Spray hours.** The card shows a suitable stretch beside «неподходящ», so
  the hours left today are sent, the verdict is called a day-as-a-whole one,
  and an answer that does not name the hours is refused once.
- **The page waits 75 s**, and the route's per-attempt timeout is 15 s with no
  same-target retry, so two answers × two models fit inside it
  (`warning-explanation-timing.test.ts` derives it). Offline and timeout are
  said from the catalogue, not in the client's English.
- **Frost is not included**: it is not on this banner, and was not asked for.

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/warning-explainer.ts` | prompt, answer checks |
| `src/app-layer/ai/safety/prescriptions.ts` | the dose filter, shared with the photo hint |
| `src/app-layer/usecases/warning-explanation.ts` | reads the block, maps failures |
| `src/app-layer/usecases/smart-defaults.ts` | `loadTodaysWarnings`, `diseaseRisk` |
| `locations/[locationId]/useWarningExplanation.tsx` | button and answer |
