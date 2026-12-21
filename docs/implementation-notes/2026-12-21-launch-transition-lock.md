# 2026-12-21: launch transition lock and queue-only breaches (P11.9)

## Design

- `openLaunch` and `rollbackLaunch` each run inside `withLaunchLock`. This is a
  `prisma.$transaction` that takes `pg_advisory_xact_lock(hashtext(LAUNCH_LOCK_KEY))`
  and then re-reads the `launch` chain. The writes inside (chain append, flag
  upserts) still go through their own paths on the shared client, so every
  flag write keeps its audit entry and cache invalidation.
- When the latest `LAUNCH_OPENED` has an unparseable snapshot, the rollback
  restores `LAUNCH_KEYS` to `enabled: false`, cohorts `[]`, and records
  `snapshotUnreadable: true`.
- When `moderationQueue` is the only breached trigger, `launch-rollback-guard`
  mails `moderation_backlog` once per streak and returns `backlog_alerted`.
  Any other breached signal still rolls back.

## Decisions

- **Lock key ≠ `platform:launch`.** The appender takes that per-scope lock on
  another connection, so holding it outside would self-deadlock.
- **Two connections per transition.** The lock's transaction and the writes are
  separate connections, which is the #1191 shape. It is acceptable here
  because the only callers are the console and a once-a-minute job. Timeouts
  are set explicitly (`maxWait` 10 s, `timeout` 60 s).
- **Close rather than restore nothing.** Closing may take `social.referrals`
  from the owner's cohort, and a person can restore that by hand. Leaving
  registration open nationally while the chain says closed cannot be noticed.
- **Mail rather than "count only notices with a snapshot".** A snapshot proves
  that a capture ran, not that the notice is genuine, so filtering on it
  leaves the signal just as reachable by an anonymous notice. The signal stays
  on readyz and its uptime alert unchanged.
