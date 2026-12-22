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
        → crop + ≤10 days of weather + the warning
        → completeWithRouting('warning-explanation')
        → no dose, no Russian; one corrected retry, else 503
```

## Decisions

- **The client sends only the kind.** The server works the warning out again, so
  a warning the block does not have is refused (`WARNING_NOT_ACTIVE`).
- **What leaves the server** is the crop, the weather and the warning. Not the
  block's name, place or any person. `tests/unit/warning-explanation.test.ts`
  pins the prompt. The consent text is unchanged (owner's ruling).
- **Nothing is stored.** A second press within the hour is answered from the
  router's cache. The retry changes its message, or the cache would return the
  refused answer.
- **Frost is not included**: it is not on this banner, and was not asked for.

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/warning-explainer.ts` | prompt, answer checks |
| `src/app-layer/ai/safety/prescriptions.ts` | the dose filter, shared with the photo hint |
| `src/app-layer/usecases/warning-explanation.ts` | reads the block, maps failures |
| `src/app-layer/usecases/smart-defaults.ts` | `loadTodaysWarnings`, `diseaseRisk` |
| `locations/[locationId]/useWarningExplanation.tsx` | button and answer |
