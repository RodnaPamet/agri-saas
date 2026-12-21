# 2026-12-20 — «Предположение на ИИ»: the on-demand photo hint (P10.8)

Owner ruling OD28 (2026-12-20): P10 includes an AI photo hint. A farmer takes or
attaches a photo — typically of a crop problem — and gets a hint, always labelled
«Предположение на ИИ», never a diagnosis or a prescription, never a pesticide dose,
on the platform AI budget and the OD11 verified-farm rule. Refs #1201.

## Where it lives, and why

**On the journal list header («Дневник»), as a button that opens a modal.** The
hint is a question a farmer asks while walking a field, before there is anything
to record, so it belongs beside «Нов запис» rather than inside an entry. A journal
entry is a compliance record (БАБХ ДНЕВНИК); attaching a speculative AI hint to
one would put a guess into a register an inspector reads. A channel post was
rejected for the same reason in the other direction: a hint posted publicly reads
as advice to every member.

The page resolves the flag and the permission on the server and passes
`{ available }` to the client, so the button exists only for someone the POST
would serve — and `available: false` still opens the modal, which then says hints
are not set up. That is the "no vision backend" state made visible.

## What already existed, and why this does not reuse it

`ai/vision` + `jobs/classify-photo.ts` classify every journal photo AUTOMATICALLY
and write `LogEntry.attributesJson.pestId`. It is unflagged, its disclaimer is
English, its recommendation is grounded in the knowledge base (so it can carry a
dose), and it is not on demand. Production has never produced a row (#2739). Left
untouched by the PR that built the hint; the owner then ruled to RETIRE it
(2026-12-20), and the follow-up PR did: no enqueue, no executor, no
`PestSuggestionCard`. Existing `pestId` data stays (no migration). A further
owner ruling the same day removed the then-callerless `ai/vision/` stack with
the optional `onnxruntime-node` dependency, its `VISION_*` env vars, the
Dockerfile prune of its foreign-OS binaries and the guards that existed only for
it. The lockfile was edited by applying exactly the delta
`npm uninstall --package-lock-only` computes (8 entries removed, 5 flipped from
`devOptional` to `dev`) onto the existing file, because that command also strips
every `libc` entry (42 → 0, measured). The optional-closure pre-install check
stayed: with only the platform binaries' `optional` flags stripped, `npm ci`
still dies on EBADPLATFORM.

## Design

```
POST /api/t/{slug}/photo-hint  (multipart `photo`)
  flag ai.photo-hint → knowledge.view → PHOTO_HINT_LIMIT (10/h, caller)
  usecases/photo-hint.ts
    size / empty / SNIFF       FILE_* codes, before anything costs
    backend configured?        PHOTO_HINT_UNAVAILABLE (503)
    assertAiBudget(ctx)        OD11 lives here — unverified farm: no budget
    scanOrRefuse(bytes)        record-less shape: nothing stored to gate later
    stripImageMetadata(…1568)  GPS out, downscaled, BEFORE a third party sees it
    readPhotoHint(…, locale)   ai/photo-hint-reader.ts — forced tool, no dose slot
    recordAiUsage(ctx)         every call, parsed or not
    toPhotoHint()              dose/mixing sentences dropped, `withheld` counted
GET  /api/t/{slug}/photo-hint  → { available }
```

## Retention — what is stored, and for how long

| what | stored? | for how long |
|---|---|---|
| the photo | **no** — held in memory for the request only | the request |
| the hint text | **no** — returned with `Cache-Control: no-store` | the request |
| `AiUsageEvent` row | yes: tenant, user, task `photo-hint`, model, token counts, cost, a RANDOM correlation id | the ledger's existing retention |
| usage counters | `photo_hint_requested`, `photo_hint_shown` — name and time only | `USAGE_EVENT_RETENTION_DAYS` (90) |
| logs | verdict, counts, withheld — never text or bytes | log retention |

The photo does reach Anthropic for the call. It goes stripped of metadata and
downscaled; what the provider retains is governed by the existing `ANTHROPIC_API_KEY`
account, as for every other AI path.

## Files

| file | role |
|---|---|
| `src/app-layer/ai/photo-hint-reader.ts` | the provider: forced-tool schema with no treatment field, model writes in the caller's language |
| `src/app-layer/ai/photo-hint-availability.ts` | leaf "is a backend configured" check, so a page need not import the SDK |
| `src/app-layer/usecases/photo-hint.ts` | the order above, the dose filter, the cannot-tell handling |
| `src/app/api/t/[tenantSlug]/photo-hint/route.ts` | GET availability, POST hint |
| `src/components/ag/photo-hint-dialog.tsx` | trigger + modal + `HintCard` (through `AiSuggestionCard`) |
| `src/lib/openapi/paths/photo-hint.paths.ts` | the contract iOS builds against |
| `src/lib/feature-flag-keys.ts`, `rate-limit.ts`, `route-permissions.ts`, `usage-events.ts` | flag, `PHOTO_HINT_LIMIT`, permission rule, two counters |
| `tests/guards/ai-spend-gate-covers-embeddings.test.ts` | the reader is an exempt provider; §5 checks its one caller gates |

## Decisions

- **The schema is the first "no dose" layer, the filter the second.** There is no
  `recommendation` field to put a treatment in; `checks` is described as things
  to CHECK. A model can still write a dose into `observations`, so every sentence
  goes through `classifyAdvisoryIntent` — the product's ONE definition of a dose —
  and `dosage` / `chemical-mixing` sentences are dropped and counted.
- **Honest failure.** No parseable answer → `cannot_tell`, never filled in. A
  `hint` whose every cause was withheld is downgraded to `cannot_tell`, so the UI
  never puts a confident heading over an empty list. All three verdicts are 200s:
  the app worked, the photo did not show enough.
- **Tenant budget, not the platform one.** The request has a farm, so
  `assertAiBudget` is the right gate, and it already carries OD11 (P3.5f).
  `isPlatformAiSpendAllowed` is for tenant-less jobs.
- **Budget before scan; scan before strip; strip before model.** An unverified
  farm costs neither a scan nor a decode; libvips never sees unscanned bytes; GPS
  never leaves the server.
- **Not behind PAST_DUE.** No `RestrictedCapability` matches — `upload` means
  storing bytes, and this stores none. Adding one is a product decision.
- **10 per hour per caller.** Each request is a paid vision call; the default
  60/min would let one person spend a month's budget in an afternoon.
- **`knowledge.view`.** Same class as `/knowledge/ask`: a paid, advisory model
  call. MECHANISATOR does not hold it, so the operator persona is not offered it.
- **The ledger's `promptHash` is a random UUID.** A hash of the photo would let
  the ledger re-identify a photo nobody kept.
- **Model: the existing Claude vision default (`claude-sonnet-4-6`).** The VM has
  `ANTHROPIC_API_KEY` set (measured by name, 2026-12-18), so no new provider.
