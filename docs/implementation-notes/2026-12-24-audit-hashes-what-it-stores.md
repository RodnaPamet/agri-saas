# 2026-12-24 — G3: an audit row hashes what it stores, and says which transaction it is on

**Commit:** see the pull request (hardening package G3).

## Design

**The hash covers the stored text.** The three chain writers (farm, organization, platform) hashed the payload as the
caller passed it and stored `JSON.stringify` of it. `canonicalJsonStringify` walks an object's own keys, so a Date
hashed as `{}` while the row kept its ISO string. Closing a machine's maintenance record passed one, so every such
row failed `GET /audit-log/verify` with `hash_mismatch` from the moment it was written, for good: the row is
immutable. `toStoredJson` (`canonical-hash.ts`) is `JSON.parse(JSON.stringify(x))`, and each writer applies it first.
One object is then redacted, hashed, stored and streamed. Redaction gains by it too: it walks plain objects only, and
used to pass a value with its own `toJSON` through unread.

**`logEvent` is told, it does not guess.** It decided "transaction or global client" by whether the client had
`$transaction`. On the installed Prisma 7.10.1 both have it, so every row took the global-client arm: a nested Prisma
transaction. The row still landed with the write, but two guarantees were gone. A fail-closed failure was rolled back
to Prisma's own savepoint, so a caller that caught the error could commit its write with no audit row. And two
`logEvent` calls started together on one transaction were refused. Now `logEvent(db, …)` always writes on `db`, and
the nine callers without a transaction use `logEventStandalone(ctx, …)`, which opens one.

**A lost security row says so.** Users, sessions and tenants are fail-closed, and `logEvent` rethrew for them before
reporting. The MFA and session callers ignore the error, because the act has already happened. So a revoked session
could have no audit row and no trace of the loss. `logEventStandalone` reports every lost row (`audit.write_failed`,
stage `log-event-standalone`, and the counter) and then throws for a fail-closed entity as before.

## Files

| File | Role |
|---|---|
| `src/lib/audit/canonical-hash.ts` | `toStoredJson` |
| `src/lib/audit/audit-writer.ts` | normalises first; runs appends on one transaction one after another |
| `src/lib/audit/org-audit-writer.ts`, `platform-audit-writer.ts` | normalise first |
| `src/app-layer/events/audit.ts` | `logEvent` always on the caller's transaction; `logEventStandalone` |
| `src/app-layer/usecases/asset-maintenance.ts` | passes the closing date as text |
| `src/app-layer/usecases/{mfa-challenge,session-security}.ts`, `src/app-layer/ai/safety/advisor.ts`, the sessions and two key-rotation route files | the nine standalone callers |

## Decisions

- **`canonicalJsonStringify` is untouched.** It also verifies stored rows, so changing it could change what an existing
  row recomputes to. Normalising at the writers cannot: verification never calls `toStoredJson`. Four fixed
  vectors, computed on the code before this change, pin the hash of a plain payload.
- **Two appends on one transaction are queued, not refused.** They share a connection, so their statements would
  interleave: both would read the same chain tip and fork the chain, and releasing one savepoint would destroy the
  other. The writer queues them per client object.
- **A fail-closed failure that is caught does not surface at commit.** Postgres turns the commit into a rollback, so
  the write is gone, which is the point of the tier. No caller in `src/` catches one today.
- **A standalone best-effort row with a malformed payload is now reported, not a 500.** The key rotation it describes
  has already been queued by then.
- The guard reads call sites and does not follow a client through a function parameter. A type-checked scan of every
  argument that hands over a database client (1,655) was run once for this change: none of the 229 `logEvent` calls
  receives a full client, and no helper that is handed the global one calls `logEvent`.

## Rows already written

They cannot be repaired. The append-only trigger has no exception, and re-hashing a row would break every link after
it. A verifier will go on reporting them, and each is recognisable as this defect. Candidates, read-only:

```sql
BEGIN READ ONLY;
SELECT count(*)                    AS rows,
       count(DISTINCT "tenantId")  AS farms,
       min("createdAt")            AS first_at,
       max("createdAt")            AS last_at
  FROM "AuditLog"
 WHERE "entity" = 'AssetMaintenance'
   AND "action" = 'UPDATE'
   AND "entryHash" IS NOT NULL
   AND "detailsJson" ->> 'summary' LIKE 'Closed % record'
   AND jsonb_typeof("detailsJson" #> '{after,closedAt}') = 'string';
ROLLBACK;
```

Rows written after this change match the query as well and verify correctly, so take the count before the deploy, or
bound `createdAt` by it. The count names the one caller found by reading every audit payload; the full answer for a
farm is `verifyTenantChain` (`GET /api/t/{slug}/audit-log/verify`), which is also read-only.

**Counted in production on 24 December 2026, before this change was deployed: 0 rows.** No farm had closed a
maintenance record, so no stored row is known to be affected.

## Risk assessment

- **Existing chains:** no stored row, no verification code and no canonical form changes. A plain payload hashes to the
  same bytes (fixed vectors).
- **Every audited write changes path**, from Prisma's nested transaction to the writer's own savepoint. That is the
  path the before-commit drain has used for the automatic rows all along. Same connection, same lock.
- **A call that is still handed the global client** would lose its best-effort row, reported as `audit.write_failed`.
  The guard and the scan above are what stand against it.
- **Fail-closed is stricter again:** an audit failure on those entities aborts the write even if something catches the
  error. `AUDIT_FAIL_CLOSED_ENABLED=0` still degrades the tier without a deploy.

## Rollback

Revert the commit; there is no schema change and no data to undo. Rows written meanwhile verify under the old code,
because verification is the same in both. The old code would go back to writing one unverifiable row per closed
maintenance record. After a deploy, watch for `audit.write_failed` in the app log.
