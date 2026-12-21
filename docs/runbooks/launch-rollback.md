# Runbook — the launch's return to cohort (P11.8, #1202, OD29)

The console calls below assume the `api` helper from
[`launch.md`](launch.md#calling-the-console).

## What happens automatically

`launch-rollback-guard` runs every minute
(`src/app-layer/jobs/launch-rollback-guard.ts`). While a launch is open it
reads the same verdict `/api/readyz` reports as `capabilities.socialSlo`
(`src/lib/slo/social-slo.ts`, thresholds in `SOCIAL_SLO`):

| trigger | breach |
|---|---|
| delivery p95, realtime or push, 5-minute window | above 2 s |
| oldest unhandled DSA notice | older than 24 h |
| `/api/social/**` 5xx rate, 5-minute window | above 1% |

**The notice queue alone does not roll back (OD41, owner ruling 2026-12-21,
amending OD29).** When the oldest-notice
signal is the ONLY breached trigger, the guard logs
`launch-guard.moderation_backlog` and mails the same recipients once per streak
(kind `moderation_backlog`), and the launch stays open. Its input is a public,
anonymous endpoint, and a stale queue is fixed by a moderator, not by closing
registration. It still rolls back when the queue is breached together with
delivery or the error rate, and it is still alerted on through readyz. The
backlog has its own streak, so delivery or the error rate still needs two
consecutive breached readings however long the queue has been stale.

A signal below its minimum sample is `insufficient` and never trips. The guard
trips on the SECOND consecutive breached reading, about two minutes after the
crossing and inside OD29's five. If Redis cannot be read it trips on the first.

A trip:

1. restores each launch key to the snapshot taken at launch, through the flag
   console's own write path (audited, cache invalidated);
2. appends `LAUNCH_ROLLED_BACK` to the `launch` chain in `PlatformAuditLog`
   with the reason and the figures;
3. logs `launch.rolled_back` at warn;
4. mails the platform tenant's active owners and admins, each in their own
   language.

It never re-opens, and it never touches `FEATURE_FLAGS_FORCE_OFF`. People who
joined while the launch was open keep their access.

## Dry run

While `launch.rollback-dry-run` is on, a breach is logged as
`launch-guard.would_roll_back` and mailed once per streak, and nothing
changes. Turn it on and off with the flag console
(`api PUT /api/admin/feature-flags '{"key":"launch.rollback-dry-run","enabled":true,"cohorts":[]}'`).
`FEATURE_FLAGS_FORCE_OFF` makes it read off, which means enforce.

## Closing by hand

```bash
api POST /api/admin/launch/rollback '{"reason":"<why, in words>"}'
```

Same restore and chain entry; the mail says "closed by hand". Nothing open
answers `200` with `rolledBack: false`.

## Re-opening

Manual only, and only once the figures that tripped it are healthy:
`api GET /api/admin/launch`, then `api POST /api/admin/launch '{"mode":"launch"}'`.
A new snapshot is taken, which after a rollback equals the old one.

## Rehearsal (P11.8's done criterion)

Done once in production before launch day. It exercises the snapshot, chain,
restore and email path against `launch.rehearsal`, a flag that gates nothing,
so no user can see it.

1. `api GET /api/admin/launch` → `closed`.
2. `api POST /api/admin/launch '{"mode":"rehearsal"}'` → `201`, snapshot holds
   one row, `launch.rehearsal` with `exists: false`.
3. `api GET /api/admin/feature-flags` → `launch.rehearsal` is `enabled: true`.
   `auth.open-registration` is untouched (absent).
4. `api POST /api/admin/launch/rollback '{"reason":"rehearsal"}'` →
   `result.rolledBack: true`, `notified` equal to the number of staff.
5. `api GET /api/admin/feature-flags` → `launch.rehearsal` is `enabled: false`.
6. Every platform owner/admin received "the launch was closed by hand
   (rehearsal)".
7. The chain holds both entries, on the VM:

   ```bash
   sudo docker exec -i agrent-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c \
     "SELECT action, \"occurredAt\", \"detailsJson\"->>'"'"'mode'"'"' AS mode
        FROM \"PlatformAuditLog\" WHERE scope = '"'"'launch'"'"' ORDER BY \"occurredAt\";"'
   ```

The automatic trip itself cannot be forced in production without a real
breach. Its behaviour is executed by
`tests/unit/launch/launch-rollback-guard.test.ts`; the rehearsal proves
everything it calls.
