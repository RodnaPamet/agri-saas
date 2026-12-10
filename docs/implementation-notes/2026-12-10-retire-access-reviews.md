# 2026-12-10 — retiring the access-review campaign surface

**Commit:** `<pending> chore(access-review)!: retire the campaign surface — 0 rows, and nothing ever linked to it`

Owner ruling the same day: **"Retire it — nobody uses it"**, answered on the measure-then-remove option with the row counts in the question.

## How it was found

Not by looking for dead code. #3483 tightened `pages-are-reachable`'s exclusions — two nav-metadata files that MENTION a route without offering a way to it — and five pages reddened. Four were legacy redirect shims. The fifth was `/access-reviews`:

```
grep -rn "'/access-reviews'" src/    →  page-segregation.ts (a CLASSIFIER)
                                        BackAffordance.tsx (a LABEL map)
                                        canonical-parents.ts (a BREADCRUMB parent)
```

No sidebar section named it. Its only real inbound reference was its own detail page's breadcrumb, which you can only reach from the list. The surface was complete — six API routes, RLS on both tables, an audit vocabulary of its own, a PDF evidence artefact for auditors, two daily sweeps, full OpenAPI coverage — and reachable only by typing the URL.

That is the #2844 shape and the **third** instance this guard has caught (`/admin/public-profile`, `/admin/usage`, this).

## Measured on agrent_production before deleting anything

| | rows |
|---|---|
| `AccessReview` | 0 |
| `AccessReviewDecision` | 0 |
| `AuditLog` with a `review_decision_*` verb | 0 |
| `AuditLog` carrying `accessReviewId` | 0 |
| `AuditLog` in the `access` category | **0** |
| `NotificationOutbox` `ACCESS_REVIEW_*` | 0 |

The last-but-one figure is the one that changed a decision. The audit vocabulary's docblock justified keeping `accessReviewId` at the top level because moving it "would change what a reader of the existing 1,203 rows finds" — and that 1,203 was the whole audit table, not this category, which holds none. So the three `review_decision_*` verbs and both fields could go rather than being kept as history. The four live `access` verbs (`login`, `logout`, `session_revoked`, `permission_changed`) stay: they have producers, and zero rows there is a statement about a young deployment rather than about the vocabulary.

## Design

Deleted: 2 pages + 2 clients + 1 layout, 6 API routes, the usecase, the repository, the schemas module, the PDF builder, the OpenAPI paths module, **2 scheduled jobs** (a daily reviewer reminder and a daily admin escalation, each scanning a table that never held a row), 2 email templates, 2 models, 3 enums, and 12 test suites.

Kept, deliberately:

- **`Evidence` and `FileRecord`.** `AccessReview.evidenceFileRecordId` pointed AT a `FileRecord`; the relation goes, nothing it pointed at does. This migration alters no surviving table at all.
- **The five count fields on `StatusChangeSchema`** (`total`, `counts`, `confirmed`, `executed`, `skipped`). The close-out wrote them, but they are generic sweep vocabulary and that schema is `.strict()`, so the next job that counts what it touched would otherwise be refused.
- **`ModuleKey.CERTIFICATION`.** It gated this route and `/processes` (#3470), so it now gates **no API route at all** — only the ag-dashboard. `MODULE_GATED_ROUTES` records that, because a module gating one page and no route is a fact worth a reader seeing rather than an error.

## What the derived guards found that a human would not have

Eighteen suites failed on the first run, every one a registry naming a deleted file. The ones worth recording:

- **`pii-relation-key-coverage` named FIVE dead relation keys** — `closedBy`, `deletedBy`, `subjectUser`, `decidedBy`, `executedBy`. All five belonged to this surface and no surviving model declares any of them. That guard exists because an instruction ("add a row when you introduce a managed model") failed the ordinary way; five dead entries from one deleted feature is what deriving the check buys, since nobody would have thought to look in the PII middleware.
- **`table-platform-drift`'s exemption is now EMPTY**, and its history is the lesson: the original entry was `AuditsClient.tsx` (GRC teardown), the access-review detail page inherited the same master/detail shape and took its place, and now it has gone too. The SHAPE is what to recognise if it returns, not either file name.
- **`metadatabar-detail-coverage` is down to two entries** — the journal and asset detail pages. Thin for a drift detector, and the honest reading rather than a number to defend.
- **`roadmap-10-completion`'s checklist item pointed at one FILE**, so it died with the file — twice, the first time with `admin/rbac`. The obsession it recorded (a raw `<table>` migrates to DataTable) is held by a tree-wide ratchet, which does not. I predicted the removal would leave 8 items and the floor reported 7.

## Files

| file | role |
|---|---|
| `prisma/migrations/20261210200000_retire_access_reviews/` | 2 tables, 12 FKs, 3 enums. No data statement and no enum rewrite — unlike #3470's phase 3, nothing survives that references them. |
| `deploy/rollback/20261210200000_retire_access_reviews.down.sql` | The inverse, generated by `prisma migrate diff` in reverse. Round-tripped on a throwaway database: restored 2 tables, 3 enums, 12 FKs, deleted its own `_prisma_migrations` row, and `migrate deploy` re-applied cleanly. |
| `src/generated/route-inventory.json` | 6 paths `live` → `retired`, each with its own reason. |
| `src/lib/auth/api-key-scope.ts` | `access-reviews` left `SCOPABLE_FAMILIES`, so a key can no longer name it — the same consequence #3470 had for `ai`. |
| `src/lib/audit/event-schema.ts` | 3 verbs + 2 fields removed; the four live `access` verbs kept with the measurement beside them. |
| `src/app-layer/notifications/enqueue.ts` | 2 arms removed, and the call-site census RE-DERIVED: it claimed five arms mapping one-to-one onto five call sites while omitting `EXCHANGE_MESSAGE`, so the claim was false when written. Four now, measured by grep. |
| `tests/contracts/acknowledged-breaking-changes.ts` | 10 `schema-removed` acknowledgements, generated from a name list with one shared `why`. |

## Decisions

**The census comment is the thing I would read first in six months.** It has been wrong twice in opposite directions — "three" while four existed, then "five, one-to-one" while six arms existed and one call site was unlisted. It is re-derived here and says, in the comment, that it is a claim to re-derive rather than a fact to trust. A hand-maintained list of call sites is the shape that goes stale silently; the only reason it was caught both times is that somebody deleted an arm and had to count.

**Nine ratchets moved, four of them only because a slack check exists.** `lint-ceiling` suppressions 1453 → 1444 and unjustified 376 → 359; `rendered-coverage-floor` 280 → 278; `rendered-viewport-switchers` 76 → 75; `pageheader-adoption` 15 → 14; `metadatabar-detail-coverage` 3 → 2; `roadmap-10-completion` 8 → 7; `infrastructure-guards` 42 → 40. Each note says a deletion is not progress — the debt went with its code, nothing was fixed.

**Four scheduled jobs in two days whose whole population was empty.** #3470 took `sla-monitor` and `schedule-trigger-sweep`; this takes `access-review-reminder` and `access-review-overdue-escalation`. When a surface is retired, its SCHEDULES are the part that goes on costing something afterwards — every few minutes, for ever, against a table nobody writes.
