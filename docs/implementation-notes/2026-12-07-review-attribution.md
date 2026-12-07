# 2026-12-07 — who decided, and why it was not knowable

**Issue:** #3358. Filed alongside: #3423. Downstream of #2735.

## What was wrong

Five platform review paths record `reviewedBy`, and three recorded a value the
caller chose:

| route | source | caller-controlled? |
|---|---|---|
| keyed `farm-claims/{id}/verify` | request body (`reviewedBy: z.string().max(200)`) | **yes, openly** |
| keyed `farm-claims/{id}/dispute` | request body | **yes, openly** |
| `support-schemes/{id}/review` | `x-request-id` header, else `'platform-admin'` | **yes, invisibly** |
| `news-derived-events/{id}/approve`\|`reject` | the same header, via a second copy of `PlatformActor` | **yes, invisibly** |
| session-gated `farm-claims/{id}/verify`\|`dispute` | `ctx.userId` | no |

The issue reported three spellings. Measured while fixing it, there were
**five** paths across **two identical copies** of one interface —
`PlatformActor` is declared verbatim in both `agri-events.ts` and
`news-derived-events.ts`.

The header case is the one worth understanding. `src/middleware.ts` is
`req.headers.get('x-request-id') || crypto.randomUUID()`, so a client-supplied
value is PRESERVED. The field recording who approved an AI-extracted ДФЗ
application date could be any string the caller sent — under a docblock calling
it "the request id rather than a user", which reads as server-generated.

This repo had already written the rule, in the feature-flag console:
*"accepting an actor id from the body would put a caller-supplied name in an
attribution field, which is worse than an absent one."* It was being applied in
one console and contradicted in four routes.

## Design

```
platformKeyGate(req)  →  { ok: true, actor: {kind:'platform-key', generation} }
                      →  { ok: false, response }        ← return as-is
                               │
                      moderatorRefFor(actor)  →  'platform-key:current'
                                              →  'user:<id>'   (session routes)
```

One helper for the value, one gate for the actor. The gate returns the actor
rather than a boolean, so a route has nothing to build and no reason to reach
for a header.

## Files

| file | role |
|---|---|
| `src/lib/auth/platform-key-gate.ts` | **new** — the gate; route-only, see Decisions |
| `src/lib/auth/platform-admin.ts` | `moderatorRefFor`'s docblock widened to say it governs platform-decision attribution generally |
| `src/app/api/admin/farm-claims/[claimId]/{verify,dispute}/route.ts` | body field removed; attribution from the gate; local `platformGate` copies deleted |
| `src/app/api/admin/support-schemes/[id]/review/route.ts` | stops reading `x-request-id` for attribution |
| `src/app/api/admin/news-derived-events/[id]/{approve,reject}/route.ts` | same, and pass the actor |
| `src/app-layer/usecases/{support-schemes,news-derived-events}.ts` | take an ACTOR, not a string |
| `src/app/api/t/[tenantSlug]/admin/farm-claims/[claimId]/{verify,dispute}/route.ts` | `user:<id>`, prefixed through the same helper |
| `prisma/schema/agriculture.prisma` | both column comments corrected — they described the request id as a "free-text platform-admin identifier" |
| `tests/guards/attribution-is-never-caller-supplied.test.ts` | **new** — three sections, each mutation-proved |

## Decisions

- **No rename of `moderatorRefFor`.** ~60 references across the moderation
  surface, to change no stored value, and `agro-calendar-overrides` had already
  stretched the name. The call site names the value for its own column instead.
  The one thing that must not happen to an attribution column is two spellings
  in it.
- **The gate is its own module.** It was part of `platform-admin.ts` for about
  ten minutes, and `worker-bundle-imports-resolve` caught it: that module is
  reachable from `scripts/worker.ts` and imported `NextRequest` as a TYPE only,
  erased at compile time. Returning a `NextResponse` needs the VALUE, which
  made `next/server` a real runtime dependency of the worker bundle.
- **Prefixing the session routes was free, and only because the column is
  empty.** Measured on `agrent_production` before changing anything: ZERO rows
  carry a `reviewedBy` — SupportScheme 2/0, NewsDerivedEvent 23/0, one PENDING
  claim. With rows in it, `user:<id>` beside a bare cuid would have been the
  split the helper's docblock forbids, and the right answer would have been to
  leave the session routes alone.
- **Attribution and correlation are now separate FIELDS** on
  `news-derived-events`'s `PlatformActor` — `actor` is stored, `requestId` is
  logged. `agri-events.ts`'s identical copy is untouched: it only ever reaches
  `logger.info`, so it carries no attribution and there is nothing there to
  confuse.
- **Two request-side `property-removed` findings are ACKNOWLEDGED**, not routed
  around. Zod strips unknown keys here, so a client still sending `reviewedBy`
  gets a 200 with its value ignored rather than a 400 — the mildest shape this
  narrowing could take, and the reason it needs no deprecation window.
- **The guard grades the PAIR, not the presence of a local gate.** Fifteen
  keyed routes hand-roll one; for thirteen that is duplication and nothing
  worse, because they need a refusal and no actor. A guard reporting thirteen
  harmless files beside the two that matter is one people learn to skim, so the
  wider cleanup is #3423.
- **Two coverage guards were WIDENED, not exempted.** They look for
  `verifyPlatformApiKey` by name, so the safer shape read as removing a guard —
  and a guard that reddens on the safer shape pushes the next author back to
  the hand-rolled copy.

## What is NOT claimed

- **It still names no person for a keyed review.** One shared
  `PLATFORM_ADMIN_API_KEY`, so the honest record is which generation
  authorised it. #2735 owns the credential model that would make it a person;
  this change makes the field honest about its limit rather than wrong about
  its meaning.
- **No migration, no backfill.** The column is empty in production, so there is
  nothing to rewrite — and nothing that would tell a reader which of two
  historical spellings an old row used, because there are no old rows.
