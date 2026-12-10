# 2026-12-09 — retiring «Процеси», phase 2: the backend

**Commits:**
- `a314b2b02 refactor(security): move webhook-safety out of the automation module`
- `1eb4c2da8 refactor(automation): remove the 14 emit call sites from live product code`
- `d1d781107 refactor(automation): delete the rule engine, the process-map API and their 18 routes`

Phase 1 (#3470) removed the page and its 134 files. This is the server half,
on the owner's ruling of 2026-12-08 — asked as *"what canvas? where does the
web app use canvas?"* and answered **"Retire the whole page, backend
included"**.

## Design

The order is the design, and it is three steps rather than one because each
step is separately reviewable and separately revertable:

```
  1. MOVE the one thing that must not die
         src/app-layer/automation/webhook-safety.ts
      →  src/lib/security/webhook-safety.ts          (13 import updates)

  2. REMOVE the producers, leaving the engine intact
         14 emitAutomationEvent call sites across 6 live usecases/jobs
         (nothing can reach the bus any more, but the bus still compiles)

  3. DELETE the engine, its API and its jobs
         src/app-layer/automation/**        7 usecases   2 services
         1 repository   2 schema modules    1 PDF builder
         18 API routes  5 jobs              2 OpenAPI path modules
```

Step 1 first because `webhook-safety.ts` is the only module in that directory
with live callers outside it — integration webhooks and Web Push. Deleting the
directory with it inside is the mistake this ordering prevents.

Step 2 before step 3 because a removal that leaves the receiver compiling is a
change a reviewer can read: if a usecase still needed an event, step 2 is where
it fails, not step 3, where the error would be one of a hundred.

## What the measurement decided

Taken on `agrent_production` BEFORE anything was deleted:

| model | rows |
|---|---|
| `AutomationRule` | 0 |
| `AutomationExecution` | 0 |
| `ProcessMap` | 0 |
| `ProcessNode` | 0 |
| `ProcessEdge` | 0 |

No farm ever authored a rule, so the engine ran for every tenant and fired for
none. That is what makes an 18-path removal in one change defensible rather
than reckless — there is no traffic to drain, and every response the retired
schemas described was an empty collection or a 404.

## Files

| file | role |
|---|---|
| `src/generated/route-inventory.json` | 18 paths flipped `live` → `retired`, each with its own reason and date. Append-only, and it is what agrent-ios#132 checks the paths it builds against. |
| `tests/contracts/acknowledged-breaking-changes.ts` | 40 `schema-removed` acknowledgements, GENERATED from a name list with one shared `why`. |
| `src/lib/auth/api-key-scope.ts` | `ai`, `automation`, `processes` left `SCOPABLE_FAMILIES`. |
| `src/app-layer/jobs/{executor-registry,schedules,types}.ts` | 5 executor registrations, 2 schedules, 5 payload types, 5 `JOB_DEFAULTS`. |
| `src/instrumentation.ts`, `scripts/worker.ts` | `installAutomationBusDispatcher` removed from both processes. |
| `src/lib/security/encrypted-fields.ts` | two `DELIBERATELY_PLAINTEXT` notes corrected: both fields now have NO writer. |
| `src/lib/swr-keys.ts` | the `automation` and `processes` key groups. |
| `jest.config.js` | the `src/app-layer/automation/index.ts` barrel exclusion. |
| `messages/{en,bg}/app.json` | the `automationSuggestions` namespace (6741 → 6735 keys, parity held). |
| `CLAUDE.md` | the Epic 60 backend section rewritten as a retirement record. |
| 4 docs | banners on `automation-events.md`, `processes-canvas.md`, `processes-realtime-collab.md`, `processes-canvas-world-class-review.md`. |

## Decisions

**The breaking-change gate is acknowledged, not quieted.** All 40 findings are
`schema-removed`, and the acknowledgement does not claim the change is
non-breaking: a client still building `/api/t/{slug}/automation/**` now gets a
404 where it got an empty list. What makes it acknowledgeable is that the 404 is
*written down* — each path carries a `retired` entry with its reason — which is
exactly what #1087 did not have when a rename left the iOS client 404ing for
four days. The entries are generated from a name list because 40
near-identical justifications is a list nobody reads, and an unread
justification is the failure that file exists to prevent.

**Retiring one route took a whole path family.**
`/api/t/{tenantSlug}/ai/automation-suggestions` was the ONLY route under
`/api/t/{tenantSlug}/ai/`, so the `ai` scope family had to leave
`SCOPABLE_FAMILIES` too — `api-key-scope-families` caught that within one run,
and reported `ai` alongside the two expected names. The assistant surface is
unaffected; it lives under `/assistant`.

**Three test files were edited rather than deleted.** Each covered a live axis
as well as a dead one:

- `tests/unit/usecases/task.test.ts` asserted that `setTaskStatus` pre-fetches
  the row to capture `fromStatus`. The emit consumer is gone and the AUDIT
  consumer is not — read after the write, `fromStatus` is always the new value
  and the row becomes useless for the "did this task pass through TRIAGED?"
  query it exists to answer. Re-anchored onto `detailsJson` and mutation-proved:
  `fromStatus: status` in the usecase reddens exactly that test.
- `tests/guards/field-operation-type-mirrors.test.ts` graded five lists against
  the `FieldOperationType` enum; the automation filter's options were one.
- `tests/unit/process-promotion-schemas.test.ts` → `promotion-schemas.test.ts`:
  the promotion-admin half is live.

**Ten more had a dead mock removed, and that mattered.** A
`jest.mock('@/app-layer/automation', () => ({ … }))` naming a deleted path
THROWS at module load, so each of those ten suites would have failed rather
than passed — the failure was loud, but it would have arrived as ten unrelated
red suites in CI rather than as part of this change.

**An empty exemption map breaks `it.each`.**
`notification-link-is-tenant-scoped`'s `ABSOLUTE_BY_DESIGN` held exactly one
entry — the automation action executor, which wrote a tenant-authored
`cfg.linkUrl`. Emptying it made `it.each(Object.keys(map))` throw
(`.each called with an empty Array of table data`), so §3 is a plain loop now,
printing the count so the vacuity is visible rather than inferred.

**Two floors moved in opposite proportions, which is why they are measured and
not derived.** `notification-copy-is-localised` lost two producers: the SLA
monitor (which localised) and the action executor (the one DELIBERATELY
unlocalised entry — it wrote a tenant's own rule name, and there is no
catalogue key for a sentence a farmer typed yesterday). So the producer floor
dropped by two and the localising floor by one, and the RATIO improved.
Deriving the second number from the first would have been wrong.

**What stayed, and why it reads like the engine.** `webhook-safety.ts` moved;
`onboarding-automation.ts` is the wizard's step actions and has never touched a
rule; `ModuleKey.AUTOMATION` / `.PROCESSES` with their plan tiers and labels
stay until phase 3, because that enum is Prisma's and `MODULE_LABELS` is typed
`Record<ModuleKey, string>`. The two `DELIBERATELY_PLAINTEXT` entries stay for
the same reason — declaring an orphaned model's column encrypted is the one
direction that makes an existing row unreadable, and nothing writes these any
more.

## Phase 3

**The drop is per-MODEL, not per-file**, and that is the thing to get right:
`automation.prisma` holds 18 models and only **seven** go —
`AutomationRule`, `AutomationExecution`, `ProcessMap`, `ProcessMapSnapshot`,
`ProcessNode`, `ProcessEdge`, `ProcessEdgePractice`. The other eleven are
live and load-bearing: `Notification`, `PushSubscription`,
`NotificationOutbox`, `OutboundMessage`, the two notification-settings
models, `ReminderHistory`, `GoogleOAuthState`, the four `Integration*`
models and `PersonPushDeferral`. Deleting the FILE would take the
notification and integration stacks with it.

It needs its own migration with an inverse script per
`deploy/rollback/README.md` — `destructive-migration-has-inverse` derives the
requirement from `DROP TABLE` in the SQL, so this cannot be forgotten — and it
is where `ModuleKey.AUTOMATION` / `.PROCESSES` and every
`Record<ModuleKey, …>` map go. Dropping an enum VALUE is the harder half: it is
a type rewrite, not a column drop, so the inverse has to recreate the type with
the values restored.
