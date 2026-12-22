# 2026-12-22 — audit rows name people by id; the screen resolves names at read time

## Design

`AuditLog`, `OrgAuditLog` and `PlatformAuditLog` are hash-chained and cannot be
rewritten. Anything written into a row that identifies a person therefore
outlives that person's erasure. Several writers put the address in:

- member events (role change, certificates, deactivate, reactivate, remove,
  custom role) wrote `membership.user.email` into `details`;
- invitations wrote the invited address into `details` and `detailsJson`
  (tenant and organisation);
- farm creation wrote `ownerEmail` into `TENANT_CREATED`;
- SCIM's `emitScimAudit` wrote `email` and `displayName`, and its `changes`
  list quoted the new name;
- login and verification events wrote `identifierHash`, an unkeyed 16-hex
  SHA-256 of the address that anyone holding the address can recompute.

Writers now name a member by user id and an invitation by its id (and the
invited domain via `invitedDomainOf`). `resolveAuditSubjects`, called by
`listAuditLogs`, batch-loads the page's memberships and invitations (two
reads per page) and substitutes the id in `details` with the member's name and
address, or "(erased account)" once the account is pseudonymised, and an
invitation's id with its address while the invitation exists. An id nothing
resolves stays as it is.

Certificate fields (`applicatorCertNo`, `agronomistCertNo`, `agronomistName`,
`operatorCertNo`) are redacted by `audit-redact.ts`, including inside a spray
entry's `conditionsJson`, because the Prisma extension's diffs would otherwise
copy them into the chain.

## Files

| File | Role |
|---|---|
| `src/app-layer/usecases/auditLog.ts` | `resolveAuditSubjects`, `ERASED_ACCOUNT_LABEL` |
| `src/app-layer/usecases/{tenant-admin,custom-roles,tenant-invites,org-invites,tenant-lifecycle,scim-users}.ts` | writers name by id |
| `src/lib/auth/security-events.ts` | no `identifierHash` in the audit row (the log keeps it) |
| `src/lib/audit/event-schema.ts` | `TenantSchema` no longer declares `ownerEmail` |
| `src/lib/audit-redact.ts` | certificate fields |
| `tests/guards/audit-rows-carry-no-addresses.test.ts` | derived writer population; interpolation, key-suffix and shorthand detection |
| `tests/integration/audit-log-names-at-read.test.ts` | stored rows name nobody; the screen names them, then "(erased account)" |

## Decisions

- **Read-time substitution, not a new column.** The rows keep their shape, the
  API keeps returning `details` as a string, and an older client sees the same
  field. The substitution is exact on the id, so it cannot match anything else.
- **The login hash goes from the chain, not from the log.** Every one of those
  rows carries `userId`, which is what correlates events; the operational log
  keeps the hash for per-identifier counting.
- **Older rows stay.** They cannot be rewritten without breaking the chain.
  The registry and the record of processing (P14) say so.
- **The organisation audit screen is not resolved.** Its invitation rows carry
  the domain only, and production has no organisations.
