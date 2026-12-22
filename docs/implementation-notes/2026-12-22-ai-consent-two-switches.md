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
                 lunar_calendar, price_trends, propose_activity, propose_cost_entry;
                 agrent_services static (no module gate), a failure one fixed sentence
  prompt         + a context line: no records, no earlier messages even in this
                 conversation, so no follow-up questions — ask for everything in one
                 message; where to turn it on, in Bulgarian and English
knowledge/ask    retrieve(includeOwn: extraData) — the farm's OWN articles only with switch 2
field-briefing   needs BOTH switches: 403 AI_EXTRA_DATA_CONSENT_REQUIRED with the first
                 alone (assertAiExtraDataConsent); the «Табло» card invites switch 2
memory-extract   queue SQL requires both switches, and both are RE-READ just before
                 each conversation is sent (skipped unstamped if either went off)
```

`farmData` is a REQUIRED field on every `ASSISTANT_TOOLS` entry, so a new tool
has to say which side it is on. `toolDefs(access)` filters what the model is
offered and `runTool(…, access)` answers a farm tool it was not offered exactly
like an unknown tool, so a hallucinated or replayed call reads nothing.

## API

- `GET /api/account/ai-consent` (and `/api/auth/me` → `user.aiConsent`): the
  existing fields plus `extraData: { enabled, consentedAt, version }`.
- `POST /api/account/ai-consent` `{ agree: true, version, extraData: boolean }`
  — `true` on, anything else off. `extraData` is REQUIRED: without a boolean it
  is 400 `AI_CONSENT_VERSION_MISMATCH` (see below). Agreeing again never
  revives an earlier switch 2.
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
  stays basic, and without switch 2 it does not even read which modules the
  farm has switched on (below).
- **The briefing line was incomplete too.** It named crops, areas and satellite
  readings; the request also carries block names, the season summary and the
  counts of open tasks and recent diary entries. The new line names them.
- **The privacy notice** said the same as the old screen; `aiSent` is
  corrected and `aiExtra` added, in both locales.
- **No backfill.** Switch 2 starts NULL for everybody, which is the truth.
- **A web page open across the deploy.** The old bundle posted the server's
  `currentVersion`, which it read from the refusal — so it would have recorded
  the 2026-12-22 version over the 2026-12-21 words. The new bundle sends
  `AI_CONSENT_TEXT_VERSION`, the version of the words it carries, and asks for
  a reload when the server's differs; the server refuses any `POST` without a
  boolean `extraData`, which no old bundle sends. Acknowledged as a breaking
  request change in `tests/contracts/acknowledged-breaking-changes.ts`.
- **The farm's own articles are farm data.** Knowledge answers used to search
  `tenantId = farm OR NULL` on switch 1. Without switch 2 they search the shared
  catalogue only (`retrieve`'s `includeOwn`).
- **The field briefing moved under switch 2** (owner ruling 2026-12-22). It is
  made automatically when «Табло» opens, from block names, crops, areas,
  satellite readings, yields, task and diary counts and matching articles —
  nothing the person handed it. Even so, «само това, което дадете» was not
  literally true of switch 1: «Обясни» sends crops and weather the server reads
  itself, and the knowledge answer sends catalogue excerpts it finds. So the
  lead says «Изпраща се само следното:» / "Only the following is sent:" and
  lists each feature's payload, and `privacy.aiSent` says the same (review of
  b792ce39). It refuses with its own code, `AI_EXTRA_DATA_CONSENT_REQUIRED`,
  because `AI_CONSENT_REQUIRED` would send a person who already agreed to AI
  features back to a question they answered. Its line moved from the switch 1
  list to `extraBody`, and from `privacy.aiSent` to `aiExtra`.
- **«Обясни» (#3787) is under switch 1**: the person presses it, and it sends
  the block's crops (up to 5), up to 10 days of weather and the forecast for
  today and tomorrow, the date, the hours still suitable for spraying (#3813), and the
  warning with its reasons — no names
  or places. One line in the dialog and in `privacy.aiSent`.
- **`agrent_services` without switch 2** no longer reads module gates (it is the
  same guide for every farm, `unavailableHere` empty), and a basic tool that
  fails reports `This tool could not answer.` instead of `err.message`, which
  can name a module or plan. Flag gates stay: they are deployment- or
  person-level, not farm data.
- **The photo hint refuses a multi-page image** (`refuseMultiPage`), because the
  pass-through would keep its metadata, and the text promises «без данни за
  местоположение».
- **Not yet built: a consent history.** Only the current state is stored; an
  append-only record of each change is #3794.
