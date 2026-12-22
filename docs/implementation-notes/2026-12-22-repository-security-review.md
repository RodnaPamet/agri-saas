# 2026-12-22: repository-wide security review

**Commits:** two sets, both titled "repository-wide hardening". The first is
PR #3766, the second is the pull request that adds this note.

## Design

Both repositories were read area by area rather than diff by diff: sign-in and
sessions, permissions, data and encryption, files, AI, the web client, outbound
requests, billing and limits, single sign-on, farm records, background jobs and
the build. Most findings were not a missing mechanism. The mechanism existed,
and one path did not go through it. The fixes therefore move a rule to the
place every caller already passes, and add a guard that derives its callers.

Six shapes cover most of the change:

1. **A rule is asked of the row, not only of the token.** A membership, role,
   suspension or hold that changed after sign-in applies on the next request
   (`src/lib/auth/session-holds.ts`).
2. **A credential ends with whoever it stands for.** API keys, push
   subscriptions and farm-issued sign-ins are checked against the person, the
   membership and the farm when they are used, not only when they are made.
3. **Work whose size a caller chooses is bounded before it starts.** Documents
   are parsed in a child process with limits, image decodes take a slot, and
   storage and AI spending are reserved under a lock before the bytes or the
   call.
4. **A repeated write is one write.** Money, stock and journal writes carry a
   replay key held by a unique index, so an offline re-send returns the row
   that the first send created, including after a deletion.
5. **The audit trail names an encrypted field and never copies it.** An entry
   says that text exists or changed. The text stays in its own column.
6. **An unknown answer is not a "no".** A session row, a provider's group list
   or a key that could not be read is a separate outcome, and never becomes a
   verdict that is stored.

## Files

| Area | Where to start |
|---|---|
| Session and role holds | `src/lib/auth/session-holds.ts` |
| Isolated parsing | `src/lib/isolation/run-isolated.ts` |
| Stored files and quotas | `src/app-layer/repositories/FileRepository.ts` |
| AI budget | `src/app-layer/ai/budget-reservation.ts` |
| Runtime database role | `docs/runbooks/db-runtime-role.md` |
| Host steps | `docs/runbooks/production-vm.md` |

## Decisions

- **Farm single sign-on and SCIM were corrected while they are still off.** The
  cost of a mistake there is lowest before a farm uses them. A real provider
  has not been tested, so the flags stay off until one has.
- **An incomplete group list keeps the last verdict.** Refusing on it would let
  a provider's outage lock a whole farm out.
- **A re-send after a deletion returns the deleted record's row, not a 409.**
  The outbox would otherwise hold an item that nobody can resolve.
- **Quota refusals are coded.** A client can then tell "the farm is full" from
  "try again later" (`STORAGE_QUOTA_EXCEEDED`, `SERVER_BUSY`).
- **Existing audit rows are left as they are.** The hashed column cannot be
  rewritten without breaking the chain. The change applies to new entries.
