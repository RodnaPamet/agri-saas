# 2026-12-21 — P11.8: the national launch and its automatic return to cohort

Refs #1202 (P11), OD29 (all of Bulgaria at once).

## Design

```
POST /api/admin/launch {mode}
  → append LAUNCH_OPENED {snapshot of each launch key}   (launch chain)
  → upsertFeatureFlag(key, on, everybody)                 (feature-flags chain, cache invalidated)

launch-rollback-guard (every minute)
  → readLaunchState(): newest `launch` chain entry
  → open? evaluateSocialSlo(readSocialSlo())               (same verdict as readyz)
  → breached twice in a row (once if Redis is down)
      dry run flag on  → log + mail once per streak, change nothing
      otherwise        → rollbackLaunch(): restore snapshot, append LAUNCH_ROLLED_BACK
                         → mail platform owners/admins

POST /api/admin/launch/rollback {reason}  → the same restore, by hand (also the rehearsal's forced trip)
```

`isAccessPending` gains a third way in: while `auth.open-registration` is on,
an ungranted account is let in AND `accessGrantedAt` is stamped.

## Files

| file | role |
|---|---|
| `src/app-layer/usecases/launch.ts` | `LAUNCH_KEYS`, snapshot, open, restore |
| `src/app-layer/usecases/launch-notify.ts` | staff mail, per recipient locale, never throws |
| `src/app-layer/jobs/launch-rollback-guard.ts` | the per-minute guard, dry run, console status |
| `src/app/api/admin/launch/route.ts`, `…/rollback/route.ts` | platform-key console |
| `src/lib/auth/access-pending.ts` | open registration, with the stamp |
| `src/lib/platform/platform-staff.ts` | platform owners/admins, shared with the referral-lead alert |
| `prisma/migrations/20261221120000_launch_audit_actions` | two `PlatformAuditAction` values |
| `docs/runbooks/launch.md`, `docs/runbooks/launch-rollback.md` | launch day, rollback, rehearsal |
| `src/lib/openapi/paths/social-slo.schema.ts` | the SLO verdict schema, shared by readyz and the launch console |
| `tests/guards/launch-rollback-shape.test.ts` | no kill switch, no direct flag write, ruled keys, cadence |

## Decisions

- **The launch set is two flags** (owner ruling 2026-12-21):
  `auth.open-registration` (new) and `social.referrals`. The social flags that
  were already on for everyone are NOT launch keys, because a rollback must
  not take a feature from people who already have it.
- **STAMP** (owner ruling): a rollback stops new arrivals only. Without the
  stamp, anyone who signed up during the launch would be sent to `/access-key`
  on their next token refresh.
- **The snapshot lives in the `launch` audit chain**, not a table, so "what
  was it before" is the record an auditor reads, and no schema had to ship a
  release ahead. Snapshot first, then widen: a crash in between leaves a
  snapshot of an unchanged state, which is a harmless restore.
- **Every flag write goes through `upsertFeatureFlag`**, so a rollback is
  audited in the `feature-flags` chain too and invalidates the 30s cache. A
  direct row write would leave the flag serving ON for up to 30s.
- **Two consecutive breached readings**, because a rollback closes
  registration for the whole country and one slow minute can tip a p95. That
  is about two minutes, inside OD29's five. Without Redis the streak cannot be
  counted, so it trips at once: fail toward safety.
- **`unknown` and `insufficient` never trip.** A guard that closed the launch
  on no data would close it on every quiet minute.
- **Dry run is a FLAG**, not an env var: flipping an env var needs a container
  recreate (CLAUDE.md, production VM). Its absence means enforce, and so does
  `FEATURE_FLAGS_FORCE_OFF`.
- **Re-opening is manual** (owner ruling). The guard only ever narrows.
- **Recipients are the platform tenant's ACTIVE OWNER+ADMIN**, exactly the
  referral-lead alert's set, now one helper. The ruling said "owners, the same
  recipients as the referral-lead alert"; those two halves disagree, and the
  shared helper follows the second.
- **The launch console GET is deliberately unthrottled**, like the flag
  console: it is what an operator polls during a breach. The POSTs keep
  `LOGIN_LIMIT`.
- **The scheduler's "a minute matching no job" test** now excludes the one
  every-minute job by name; nothing else may fire off its pattern.
- **The rehearsal uses a throwaway key** (`launch.rehearsal`) that gates
  nothing, so the snapshot, chain, restore and mail run in production with no
  user-visible effect. The automatic trip cannot be forced without a real
  breach, so its behaviour is held by the unit suite.
