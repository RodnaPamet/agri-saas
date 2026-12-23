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

A supersede now DELETES the older version rather than setting `supersededAt`
(screening): the older row held the person's own sentence, survived «Изтрий»
on the newer point, and was sent to the provider on every later extraction.
`memory-extract` reads current points only, so no row deleted or superseded
before the ruling reaches the model either.

The only reader that can still hold deleted text afterwards is an extraction
already in flight: `memory-extract` read the turns, sent them to the model,
and the person pressed «Изтрий» meanwhile. Its stamp is now a conditional
`updateMany({ id, deletedAt: null })` inside the same transaction as the
points, and a zero count throws, which rolls the points back. Recall
(`searchPastConversations`) and the window replay read rows that no longer
exist, so they need no change.

**`personal-data-retention`**, daily 04:35 UTC, one job and one switch per
kind:

| kind | rule | constant | flag |
|---|---|---|---|
| `UserSession` | deleted N days after it ended (revoked, or expired unrevoked); never a live one | `SESSION_RETENTION_DAYS` (90) | `privacy.retention-sessions` |
| `NotificationOutbox` | deleted N days after SENT (`sentAt`) or finally FAILED (later of `createdAt`, `sendAfter`); never PENDING | `EMAIL_COPY_RETENTION_DAYS` (90) | `privacy.retention-email-copies` |
| `AiUsageEvent` | `userId` set NULL N calendar months after `createdAt`; the row and totals kept, nothing deleted later | `AI_USAGE_PERSON_LINK_MONTHS` (12) | `privacy.retention-ai-usage` |
| assistant tombstones | `AssistantConversation` with `deletedAt` set; `AssistantMemoryFact` with `deletedAt` or `supersededAt` set; any age | — | `privacy.retention-assistant-tombstones` |

The constants live in `src/lib/privacy/retention-periods.ts`, import-free, so
the privacy notice can interpolate them.

A kind whose flag is absent or OFF is a DRY RUN: it is counted with the same
SQL predicate it would delete with, and the count goes to the log line
(`personal-data-retention.dry_run` when nothing was enforced,
`personal-data-retention.applied` otherwise, with `enforced` naming the kinds).
ON deletes that kind only. A payload `dryRun` can force a dry run, never
enforcement. The four keys sit in `DELIBERATELY_ROWLESS_FLAG_KEYS` until the
owner turns each on, which is what lets the owner read each production count
before acting on it.

The owner read the counts and turned all four on, on 2026-12-23.

## Files

| File | Role |
|---|---|
| `src/lib/privacy/retention-periods.ts` | the three periods |
| `src/app-layer/jobs/personal-data-retention.ts` | the sweep |
| `src/app-layer/jobs/{executor-registry,schedules,types}.ts` | registration, 04:35 UTC, payload |
| `src/lib/feature-flag-keys.ts` | the four `privacy.retention-*` keys, rowless |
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
  `reachedCap` and continues tomorrow. Sessions use 500-row chunks, because a
  session delete cascades to its refresh tokens and native auth codes;
  `sessionCredentialsCascaded` reports how many, in the dry run too.
- **One kind failing does not stop the others.** Each runs in its own
  try/catch; the summary is always written with the counts reached, `failed`
  names the kinds that failed, and the run ends as failed.
- **A session row outlives every token.** The per-request session check
  accepts a token whose row is missing, so `SESSION_RETENTION_DAYS` (90) must
  stay longer than the longest token or session window (30 days);
  `personal-data-retention-periods.test.ts` holds it.
- **PENDING mail is counted, never deleted.** `pendingEmailsPastRetention`
  reports PENDING rows older than the e-mail period.
- **Months are calendar months, clamped.** `monthsBefore` takes 29 February
  minus twelve months to 28 February, not 1 March.
- **The cost of a real «Изтрий»** is stated in `assistant-memory.ts`: the
  extractor no longer sees a forgotten point, so a conversation not yet read
  (a LATER one, or an EARLIER one still waiting) in which the person said the
  same thing can teach it again. «Изтрий всичко» closes the earlier half: in
  the same transaction it stamps every conversation of the person's not yet
  read, so only conversations after the press are read. One point does not,
  because stamping would throw away everything else those conversations hold.
- **Follow-up after screening.** A supersede deletes only an unedited row
  (rule 6 at the write), and when nothing matches, the replacement is not
  written: an edit or a delete made while the model was answering holds. The
  sweep counts each chunk as it commits, so a later failure keeps the count;
  and an unrevoked expired session an iPhone still receives through is not
  deleted, because APNs delivery reads a missing row as signed out and would
  drop the phone's registration.
