# 2026-12-22 — AI consent: the true text, two switches, everyone asked again

**Commit:** see the PR that adds `src/app/api/account/ai-consent/extra-data/route.ts`.

Owner ruling 2026-12-22. The 2026-12-21 consent screen said «Само това, което
изпращате». That was not true of the assistant: the stream route also sent the
conversation window, the remembered-notes block and the screen context, and
its tools returned farm records to the provider. The text is corrected, the
choice is split into two switches, and `AI_CONSENT_VERSION` moves to
`2026-12-22` so everybody is asked again.

## Design

```
switch 1  «Функции с ИИ»                         User.aiConsentAt / aiConsentVersion
switch 2  «Асистентът да вижда данните на стопанството»  User.aiExtraDataConsentAt / …Version
          (counts only while switch 1 is current)

assertAiConsent(userId) ──► 403 AI_CONSENT_REQUIRED   (switch 1 off or stale)
                        └─► { extraData }             (switch 2, same read)

assistant/stream, extraData = false:
  profile        not read          (buildProfileBlock never called)
  window         not read          (loadWindow never called)
  screen         not rendered
  tools          only farmData:false — agrent_services, soil_guide, list_promotions,
                 lunar_calendar, price_trends, propose_activity, propose_cost_entry
  prompt         + a context line: say the farm's records cannot be seen while the
                 switch is off, and where to turn it on (Профил → Функции с изкуствен интелект)
memory-extract   queue SQL requires both switches
```

`farmData` is a REQUIRED field on every `ASSISTANT_TOOLS` entry, so a new tool
has to say which side it is on. `toolDefs(access)` filters what the model is
offered and `runTool(…, access)` answers a farm tool it was not offered exactly
like an unknown tool, so a hallucinated or replayed call reads nothing.

## API

- `GET /api/account/ai-consent` (and `/api/auth/me` → `user.aiConsent`): the
  existing fields plus `extraData: { enabled, consentedAt, version }`.
- `POST /api/account/ai-consent` `{ agree: true, version, extraData?: boolean }`
  — `true` on, `false` off, absent unchanged.
- `DELETE /api/account/ai-consent` — both off.
- `POST /api/account/ai-consent/extra-data` `{ agree: true, version }` — 403
  `AI_CONSENT_REQUIRED` unless switch 1 is current; `DELETE` — switch 2 off.

## Decisions

- **Old iPhone builds** (agrent-ios `AIConsent.swift`, read at c8b32d6) send
  their OWN `AIConsentText.version` ("2026-12-21"), never the server's echo.
  After the bump every AI feature answers 403, the old sheet shows the old
  text, and «Съгласен съм» is refused — locally (`wordingIsKnown`), or by the
  server's 400 `AI_CONSENT_VERSION_MISMATCH` — with «Текстът на съгласието е
  променен. Обновете приложението…». The old text is never recorded as consent
  to the new one. `extraData` is an unknown key to that build's `Decodable`.
- **Not read, rather than read and dropped.** With switch 2 off the route never
  builds the profile or loads the window, so nothing farm-derived exists in
  the request to leak by a later edit. `buildAssistantMessages` drops them too,
  because it is the function that builds what is sent.
- **Where a tool sits.** Anything that reads the tenant's own rows is farm data,
  including `list_exchange_listings` (it returns the farm's own listings beside
  others') and `propose_treatment` (it resolves parcels). `agrent_services`
  stays basic: it reports which product surfaces the farm has switched on, not
  any record.
- **The briefing line was incomplete too.** It named crops, areas and satellite
  readings; the request also carries block names, the season summary and the
  counts of open tasks and recent diary entries. The new line names them.
- **The privacy notice** said the same as the old screen; `aiSent` is
  corrected and `aiExtra` added, in both locales.
- **No backfill.** Switch 2 starts NULL for everybody, which is the truth.
