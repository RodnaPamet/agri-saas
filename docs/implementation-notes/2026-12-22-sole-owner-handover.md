# 2026-12-22: sole-owner handover before account deletion, and the web deletion screen

**PR:** #3792 (owner decision 2026-12-22). Refs #3784.

## Design

Erasure (P5.6b) pseudonymises the person and keeps the only owner's
`TenantMembership` row. #3784 ends that row instead. Either way, the farm is left
with no owner anybody can sign in as. An administrator can still invite people
and change roles. What is lost is an owner, and with it the ability to appoint
one, manage billing or close the farm.

So the deletion flow warns first and offers a handover:

```
GET  /api/account/deletion/farms     farms where the caller is the only usable owner
POST /api/account/deletion/handover  { tenantSlug, newOwnerUserId } -> candidate OWNER, caller ADMIN
```

Both routes are person-scoped (`getUserCtx`) and checked in the usecase,
because no slug in the path resolved a tenant or role upstream:

- The caller's ownership is re-read inside the transaction.
- The farm's second factor is checked with `isSecondFactorOwed`, the same
  predicate `getTenantCtx` uses.

The web screen is `DeleteAccountSection` on `/account/security`. It has four
stages:

| stage | what it shows |
|---|---|
| idle | the notice's own paragraphs |
| review | every sole-owned farm, handed over or explicitly left |
| confirm | a typed word |
| pending | the date, the cancel, and the farm rows without skip |

A pending deletion is also visible outside that screen:

- `/login` shows a notice after the request.
- The farm and account layouts show a banner while the deletion is pending.
- `/suspended` offers the cancel when `subjectMayCancelErasure` allows it.

## Files

| file | role |
|---|---|
| `src/app-layer/usecases/sole-owner-handover.ts` | list and handover: locks, custom-role clear, audit, email |
| `src/lib/auth/second-factor-owed.ts` | the one per-farm second-factor rule, shared with `getTenantCtx` |
| `src/app-layer/context.ts`, `types.ts` | `UserContext.secondFactor` carries the session's claims |
| `src/app/api/account/deletion/{farms,handover}/route.ts` | the two routes |
| `src/app-layer/usecases/account-erasure.ts` | `getAccountDeletionState`, with `cancellable` |
| `src/app/account/security/DeleteAccountSection.tsx` | the web flow |
| `src/app/suspended/CancelErasure.tsx`, `src/app/login/DeletionRequestedNotice.tsx`, `src/components/account/DeletionPendingBanner.tsx` | the pending deletion outside the screen |

## Decisions

- **Promotion clears `customRoleId`.** A custom role replaces a membership's
  permissions with its base role's, and no custom role carries OWNER's.
  Without the clear, the new owner would read OWNER and hold an editor's
  rights. `transferTenantOwnership` and `updateTenantMemberRole` share the
  older gap; that is #3795.
- **Row locks, not a stronger isolation level.** Both membership rows are
  locked FOR UPDATE in id order, and the candidate's `User` row FOR SHARE.
  The checks run after the locks. Two handovers at once leave one owner,
  because the second re-reads the caller as ADMIN and answers
  `FARM_NOT_OWNED`. A suspension racing the handover waits for it.
- **A second owner counts only if usable.** An owner who is suspended,
  awaiting deletion or erased can't act, so the farm is still listed.
  Erased accounts are out of `otherActiveMembers` as well.
- **Bearer sessions are checked per farm.** A native bearer keeps the
  session-wide `mfaPending` false and lists owed farms in
  `mfaPendingTenantIds` (#3199). `getUserCtx` admits it, so the handover
  refuses `MFA_REQUIRED` for that farm, and the list shows the farm with no
  candidates.
- **A farm owing a factor says so (`needsSecondFactor`).** Its `candidates`
  are empty, and without the flag both clients would read that as "nobody
  can take over". The web links that farm's code page, returning to this
  section. In practice a cookie session never sees the flag: owing any farm's
  factor sets the session-wide `mfaPending`, and the middleware sends every
  person path to the code page first. A native bearer does see it.
- **The freeze lets exactly three farm MFA steps through** (item 16): POST
  `challenge/verify`, `enroll/start` and `enroll/verify`, anchored to one
  slug segment. Before this, a frozen person whose farm REQUIRES a factor
  could never present it. That meant they could not cancel or hand over,
  because both refuse `MFA_REQUIRED` until the factor is presented. The farm's
  MFA policy and removing an enrolment stay frozen.
- **`/login` trusts nothing in its query.** `erasesAt` is shown only in the
  exact `toISOString()` form, only if it round-trips, and only inside the grace
  window. Anything else gets the sentence without a date. `DELETION_GRACE_DAYS`
  moved to `src/lib/privacy/deletion-grace.ts`, so the client notice can read
  it without importing Prisma.
- **The confirm is a typed word, not a password.** Accounts made through
  Google, Apple, Entra or SSO have no password. The iPhone uses its own
  confirmation dialog.
- **The farms check is advisory.** If it fails, the person can retry or go
  on without it. Deletion never depends on it.
- **The request and the sign-out are separate outcomes.**
  - A 2xx is recorded whatever the sign-out does.
  - A 401 or a lost answer is UNKNOWN: the request may have landed and
    revoked this session. The person is told to sign in and check.
- **A handover is permanent.** It is confirmed in a dialog naming the person
  and the farm, because it isn't reversed if the deletion is cancelled. The
  API description says the same.
- Follow-up, not here: warn about unsent offline work before confirming
  (#3796).
