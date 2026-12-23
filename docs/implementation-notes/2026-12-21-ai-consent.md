# 2026-12-21 — AI processing consent (ask once, before first AI use)

**Commit:** see the PR that adds `src/lib/legal/ai-consent.ts` (Refs #1202).

> **Superseded in part on 2026-12-22**: the text was corrected, a second switch
> was added and the version moved — see
> `2026-12-22-ai-consent-two-switches.md`.

Owner ruling 2026-12-21, driven by App Store guideline 5.1.2(i): before a
person's first use of ANY feature that sends their data to the external AI
provider, show a one-time screen naming the provider and what is sent, with
Agree / Not now. AI stays off for that person until they agree. agrent-ios#852
is the client half.

## Design

```
User.aiConsentAt / aiConsentVersion  (per PERSON, additive, nullable)
        │
        ├─ GET/POST/DELETE /api/account/ai-consent   (getUserCtx; no-store)
        ├─ GET /api/auth/me → user.aiConsent          (same object)
        │
        ├─ assertAiConsent(ctx.userId) → 403 AI_CONSENT_REQUIRED
        │     on: assistant/stream, knowledge/ask, grain/costs/invoice-scan,
        │         reports/field-briefing, POST photo-hint,
        │         locations/{id}/warning-explanation (2026-12-22, #3773)
        │
        └─ memory-extract job: queue SQL joins User and requires current consent
```

Consent counts only under the CURRENT `AI_CONSENT_VERSION`. Changing the
screen's wording means bumping that constant, which asks everybody again —
consent to an older text is not consent to the new one.

Web client: `useAiConsentGate()` in `src/components/ai/ai-consent.tsx` returns
`{ ensure, dialog }`. Surfaces call `ensure()` before the AI request: the
photo hint dialog and the share landing (before sending the photo), the
knowledge «Попитай» modal (before it opens), and the field-briefing card,
which turns the route's 403 into the question rather than hiding itself.
The assistant and invoice scan have no web client; the server gate covers them.
Withdrawal is `AiConsentCard` on `/account/profile`.

## Population

`tests/guards/ai-routes-require-consent.test.ts` DERIVES the AI routes: a route
whose imports reach a module importing `@anthropic-ai/sdk` or `openai`. Seeding
on `completeWithRouting` was tried first and found two routes of five — invoice
scan, photo hint and the field briefing call the SDK directly.

Two derived routes are EXEMPT, each because it sends none of the person's data:

| route | why |
|---|---|
| `admin/promotions/leaflet-scan` | platform-operator console; reads a supplier leaflet |
| `mzh/documents/{id}/key-points` | summarises a public МЗХ document, stored once and shared; stays ungated by owner ruling 2026-12-21 |

## Out of scope: platform background jobs

These call the provider but send no individual's data, so the ruling leaves
them out:

| job | input |
|---|---|
| `news-importance`, `news-event-extractor` | public news items |
| `mzh-key-points`, `mzh-document-analyst` | public ministry documents |
| `support-scheme-extractor` | public ДФЗ scheme documents |
| `promotion-leaflet-reader` | supplier leaflets uploaded by the platform operator |
| `notice-scorer` | flag `moderation.notice-score`, OFF (OD32) |
| `embed-chunks` | knowledge corpus; no embeddings backend in production |

`memory-extract` is NOT in this list: it sends a person's own assistant
conversation, so it is gated in its queue query.

"Risk analysis" (`parcel-risk.ts`) calls no model; there is nothing to gate.

## Decisions

- **Fails CLOSED on a read error**, the opposite of the age hold: the failure
  direction sends a person's data to a third party they did not agree to.
- **Per person, not per farm.** The data is the person's, and a person in two
  farms agrees once.
- **Agreeing twice keeps the first timestamp** — the record is when they
  agreed, not the latest click. Enforced in the `updateMany` WHERE.
- **`agree` must be the boolean `true`** and `version` must match, so "Not now"
  is simply not calling the POST, and a stale screen cannot record consent to
  text the person never saw.
- **Field briefing is gated even though it is a GET**: it is generated on the
  person's request. The tenant-scoped Redis cache of a briefing generated for a
  consenting colleague is still refused to a non-consenting person.
- **Additive only**: two nullable columns and one new `/me` field, so older iOS
  builds keep working (they see the new 403 on AI routes, with a translated
  message).
