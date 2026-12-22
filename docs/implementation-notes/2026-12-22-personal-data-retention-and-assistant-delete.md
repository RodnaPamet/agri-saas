# 2026-12-22 — personal-data retention sweep, and «Изтрий» that deletes

## Design

Two owner rulings of 2026-12-22, one PR.

**The assistant's «Изтрий» removes rows.** `deletePastConversation` and
`deleteAllPastConversations` now `deleteMany` the `AssistantConversation`
rows; their `AssistantTurn` rows go by the FK cascade. `forgetRememberedPoint`
deletes the point; `forgetAllRememberedPoints` deletes every row of the
person, superseded versions included, and still returns the VISIBLE count.
Tombstones written before the ruling (`deletedAt` set) stay unaddressable and
are removed by the sweep below.

The only reader that can still hold deleted text afterwards is an extraction
already in flight: `memory-extract` read the turns, sent them to the model,
and the person pressed «Изтрий» meanwhile. Its stamp is now a conditional
`updateMany({ id, deletedAt: null })` inside the same transaction as the
points, and a zero count throws, which rolls the points back. Recall
(`searchPastConversations`) and the window replay read rows that no longer
exist, so they need no change.

**`personal-data-retention`**, daily 04:35 UTC, one job and one switch:

| kind | rule | constant |
|---|---|---|
| `UserSession` | deleted N days after it ended (revoked, or expired unrevoked); never a live one | `SESSION_RETENTION_DAYS` |
| `NotificationOutbox` | deleted N days after SENT (`sentAt`) or FAILED (later of `createdAt`, `sendAfter`); never PENDING | `EMAIL_COPY_RETENTION_DAYS` |
| `AiUsageEvent` | `userId` set NULL N calendar months after `createdAt`; totals kept | `AI_USAGE_PERSON_LINK_MONTHS` |
| assistant tombstones | `AssistantConversation` / `AssistantMemoryFact` with `deletedAt` set, any age | — |

The constants live in `src/lib/privacy/retention-periods.ts`, import-free, so
the privacy notice can interpolate them.

`privacy.retention-enforce` absent or OFF is a DRY RUN: each kind is counted
with the same SQL predicate it would delete with, and the counts go to the log
line `personal-data-retention.dry_run`. ON deletes. A payload `dryRun` can
force a dry run, never enforcement. The key sits in
`DELIBERATELY_ROWLESS_FLAG_KEYS` until the owner turns it on.

## Files

| File | Role |
|---|---|
| `src/lib/privacy/retention-periods.ts` | the three periods |
| `src/app-layer/jobs/personal-data-retention.ts` | the sweep |
| `src/app-layer/jobs/{executor-registry,schedules,types}.ts` | registration, 04:35 UTC, payload |
| `src/lib/feature-flag-keys.ts` | `privacy.retention-enforce`, rowless |
| `src/app-layer/usecases/assistant-conversations-control.ts` | real delete |
| `src/app-layer/usecases/assistant-memory.ts` | real delete |
| `src/app-layer/jobs/memory-extract.ts` | conditional stamp |
| `src/lib/openapi/paths/account.paths.ts` | descriptions no longer promise a tombstone |

## Decisions

- **Session readers.** The concurrency cap (`evictOldestSessionsToFit`),
  «Моите устройства» (`listActiveSessionsForUser`) and the admin lists all
  filter `revokedAt: null, expiresAt > now`, so none reads a row the sweep can
  remove. A deleted session's native refresh tokens and auth codes cascade, and
  both lookups already refuse a missing row.
- **Outbox dedupe.** Both writers (`enqueueEmail`, the digest dispatcher) put
  the UTC day in `dedupeKey`, so deleting an old row cannot let a producer send
  the same mail again. The bell-side sweeps (lease expiry, delivery window,
  ЕПОРД) dedupe against `Notification`, which this job does not touch.
- **Insurance leads in the outbox** are covered like every other type: they are
  copies of mail already sent, and the lead lives on `InsuranceLead` under its
  own retention.
- **AI budget.** `getCurrentCount('ai_tokens')` sums by tenant and month, never
  by person, so clearing `userId` changes no budget.
- **Bounded.** Each kind deletes in `LIMIT`ed chunks (5,000 × 20 per run),
  the `usage-event-retention` shape; a kind that hits the cap reports it in
  `reachedCap` and continues tomorrow.
- **The cost of a real «Изтрий»** is stated in `assistant-memory.ts`: the
  extractor no longer sees a forgotten point, so a LATER conversation in which
  the person says the same thing can teach it again. The conversation the
  point came from is already stamped and is not re-read.
