# 2026-12-13 — Advice through the safety advisor, Bulgarian-aware (#3505)

**Commit:** see the pull request for `claude/agri-advisor-live` (stacks on #3506).

## Design

Owner decision 2026-12-13: route advice through the safety advisor, and make it
read Bulgarian. Before this change the advisor (`askAdvisor` →
`askAgronomyAdvisor`) had no production caller, `/knowledge/ask` called
`askKnowledgeBase` with no intent handling and no disclaimer, the intent
classifier could not match Cyrillic at all, and the disclaimer was English.

```
POST /knowledge/ask
  └─ isFeatureEnabled('ai.advisor-routing', userId)   read per request, default OFF
       OFF → askKnowledgeBase(ctx, query)              → { answer, sources }        (unchanged)
       ON  → askAdvisor(ctx, query)
               ├─ askKnowledgeBase(ctx, query, opts)    SAME retrieval + answer (called, not copied)
               └─ guardKnowledgeAnswer(query, kb)       pure
                    intent  = classifyAdvisoryIntent(query)     (Unicode boundaries, bg terms)
                    locale  = advisoryLocale(query)             (Cyrillic → bg, Latin → en, else bg)
                    high-stakes && no sources → safe fallback (locale), refused, audited
                    every result → disclaimer (locale)
             → { answer, sources, intent?, disclaimer? }   two OPTIONAL members
```

The classifier's defect was mechanical: every pattern used `\b` with no `u`
flag, and JavaScript's `\b` is ASCII-only, so a Cyrillic letter is a non-word
character to it. Patterns are now built by one `word()` helper with
`(?<![\p{L}\p{N}])` / `(?![\p{L}\p{N}])` and the `u` flag, and a unit test fails
if a bare `\b` pattern is reintroduced. The Bulgarian terms are conservative and
each is chosen against a named near miss (see the module docblock):
«доз…» is enumerated so it cannot swallow «дозряване», «норма» counts only as
«норма на внасяне / приложение / пръскане / торене» or «разходна норма», bare
«дка» never counts (only a unit ratio), «разрешен…» counts but «разреша» does
not, and «ПРЗ» is a chemical noun rather than a regulatory signal.

Probe on the unchanged code (`classifyAdvisoryIntent`):

| question | before | after |
|---|---|---|
| Каква е дозата на глифозат за декар? | general | dosage |
| Колко мл препарат на декар да използвам…? | general | dosage |
| Норма на внасяне на амониева селитра при пшеница | general | dosage |
| Може ли да смеся хербицид и фунгицид в една резервоарна смес? | general | chemical-mixing |
| Какъв е карантинният срок на този препарат преди прибиране? | general | regulatory |
| Разрешен ли е този ПРЗ от БАБХ за царевица? | general | regulatory |
| Кога да сея пшеницата? / Какъв сорт слънчоглед да избера? | general | general |

## Files

| File | Role |
|---|---|
| `src/app-layer/ai/safety/classify-intent.ts` | Unicode-bounded patterns; Bulgarian dosage / mixing / regulatory terms |
| `src/app-layer/ai/safety/disclaimer.ts` | Disclaimer and safe fallback per `Locale`; `advisoryLocale` |
| `src/app-layer/ai/safety/knowledge-guard.ts` | New: the pure guard over a knowledge-base answer |
| `src/app-layer/ai/safety/advisor.ts` | `askAgronomyAdvisor` answers in the question's language; audit helper exported |
| `src/app-layer/usecases/agronomy-advisor.ts` | `askAdvisor` = `askKnowledgeBase` + guard + refusal audit |
| `src/app/api/t/[tenantSlug]/knowledge/ask/route.ts` | The flag branch |
| `src/lib/feature-flag-keys.ts` | `ai.advisor-routing` registered |
| `src/lib/openapi/paths/knowledge.paths.ts`, `src/generated/openapi.json` | Optional `intent` / `disclaimer`; `AI_BUDGET_REQUIRES_VERIFIED_FARM` named on the 403 |
| `src/app/t/[tenantSlug]/(app)/knowledge/KnowledgeAskModal.tsx` | Renders the disclaimer, and the safe fallback beside the empty state |
| `scripts/ai/eval/run.ts`, `baseline.json`, `datasets/safety-cases.json` | Suites stop self-scoring; four Bulgarian safety cases |
| `tests/contracts/error-codes-are-documented.test.ts` | Stale comment corrected; entry removed |

## Decisions

- **The live route keeps the knowledge base's answer.** `askAdvisor` calls
  `askKnowledgeBase` rather than reimplementing it, so retrieval, prompt and
  model task are identical under both flag settings and cannot drift. The guard
  only adds intent, a safer answer where there were no sources for a high-stakes
  question, and the disclaimer.
- **`askAgronomyAdvisor` stays unrouted.** It refuses every dosage question that
  names no product (`productItemId`), and this route carries none, so routing it
  there would have refused every dosage question asked and changed every other
  answer's prompt and tier. It remains the offline subject of the safety eval
  suite. Making a grounded dosage answer come from structured product data, and
  escalating high-stakes questions to the premium tier on the live path, are
  separate decisions.
- **Spend gates are unchanged by construction.** The guard calls no model; the
  model and embedding calls are `askKnowledgeBase`'s, which reach
  `completeWithRouting` (`assertAiBudget`) and `retrieve`'s own gate. The
  refusal path runs only where `askKnowledgeBase` already returned without a
  model call.
- **Copy stays in `disclaimer.ts`, not the catalogue.** It is safety copy with
  structural guards and verbatim eval comparisons, beside `NO_SOURCES_ANSWER`,
  which is a constant for the same reason. A `Record<Locale, string>` makes a
  third locale a compile error until it has copy.
- **Language from the question, `bg` when undecidable.** The asker is a signed-in
  user whose `uiLanguage` defaults to `bg` (`RECIPIENT_FALLBACK_LOCALE`), not an
  anonymous visitor (`DEFAULT_LOCALE`).
- **"Not in my sources" for a GENERAL question is unchanged** (and still
  English, as before): replacing it is outside "same answer".
- **The `classify-photo` job keeps `askKnowledgeBase`.** Its question is composed
  from a classifier label, not typed by a farmer.
- **Eval suites report "not assessed" offline.** MCQ and open used to grade the
  reference against itself (`meanScore: 1` for answers nobody gave). A system
  answer needs a model; offline they are `null`, with a live backend the general
  model answers WITHOUT retrieval and the report labels it so. A `null` baseline
  compares with nothing. The `ai-evals` CI job stays non-blocking
  (`continue-on-error` untouched).
- **The flag row is the owner's act.** No seed, migration or environment sets
  it; until a row exists `feature-flags-capability` lists it in `missingRows`.
  Turning it off is the rollback and propagates within the 30 s flag cache.
