# 2026-12-07 — «Моите устройства»: signing out ONE device

**Issue:** #3271. Filed alongside: #3419.

## What was wrong

Three revocation routes existed and all three worked the same way: increment
`User.sessionVersion`, which every session check compares against. That is one
counter per person, so **the smallest thing any route could revoke was "all of
this person's sessions, in every farm"**:

| route | scope |
|---|---|
| `POST security/sessions/revoke-current` | the caller's sessions — all of them, despite the name |
| `POST security/sessions/revoke-user` | one member's sessions, all of them |
| `POST security/sessions/revoke-all` | every ACTIVE member of the farm |

`revoke-current` is the route a client developer reaches for to build "sign out
this device". Its name suggests exactly that affordance and its behaviour is the
broadest available for one person, so the remedy for a lost phone also signed
somebody out of the phone in their hand.

**The issue's premise was partly wrong, and that made the fix much smaller.** It
says there is "no route that LISTS a person's sessions" and that a device picker
"has nothing to populate itself from". Measured: `/api/t/{slug}/admin/sessions`
has listed sessions and revoked ONE by id since Epic C.3, and
`listActiveSessionsForUser(userId)` is already person-scoped with no tenant
filter. What was missing was not the machinery but a SELF-SERVICE surface: both
halves sit behind `admin.members`, which is an admin managing colleagues.

## Design

```
GET  /api/account/sessions   getUserCtx → listActiveSessionsForUser(ctx.userId)
                                        → rows, with `current` from ctx.userSessionId
DELETE /api/account/sessions getUserCtx → revokeOwnSession({ userId, sessionId })
                                        → stamps revokedAt on ONE row
                                        → sessionVersion untouched
```

The web screen is on `/account/security`, beside the password form.

## Files

| file | role |
|---|---|
| `src/lib/security/session-tracker.ts` | `revokeOwnSession` — ownership in the `where`, no `sessionVersion` bump |
| `src/app/api/account/sessions/route.ts` | **new** — GET + DELETE, person-scoped |
| `src/lib/dto/account-sessions.dto.ts` | **new** — the response shapes |
| `src/lib/schemas/index.ts` | `RevokeOwnSessionSchema` (declared once, #1555) |
| `src/auth.ts`, `src/lib/auth.ts`, `src/app-layer/types.ts`, `src/app-layer/context.ts` | `userSessionId` carried from the token through to `UserContext` |
| `src/app/account/security/DeviceList.tsx` | **new** — the screen |
| `src/app/account/security/page.tsx` | mounts it |
| `src/lib/openapi/paths/account.paths.ts` | both operations, with what `revoked: false` means |

## Decisions

- **Person-scoped, across every farm** (owner ruling). The admin sibling filters
  by `tenantId` and is right to; here it would hide the one device somebody
  needs to kill. Production has 5 live sessions across 2 users in 1 tenant, so
  the difference is latent rather than live — which is exactly when it is cheap
  to get right.
- **Row-level, and `sessionVersion` must not move.** That is what makes "this
  device" expressible at all, and a change that bumps it would restore the old
  behaviour while the API answered identically. Pinned by an integration test
  rather than left to a comment.
- **Not yours ≡ does not exist.** `sessionId` is an id the caller did not
  choose. The ownership lives in the `where` rather than in a comparison after
  the read: a wrapper around `revokeSessionById` would do the lookup twice and
  leave the un-owned path one forgotten line from revoking a stranger's session.
- **An already-revoked row of your own is `revoked: false` WITH its id.**
  Idempotence, not a refusal — a retrying client must not be told it failed, and
  the echoed id is what separates this from the two indistinguishable cases.
- **The id goes in the DELETE BODY**, not a path or query parameter: iOS logs
  the full URL unsuppressably (the P5.2b precedent), and a session id in a
  device log is the one identifier this route exists to retire.
- **Revoking the CURRENT session is allowed** and navigates to `/login`. It is
  "sign out here", which is a thing people do; a full navigation rather than a
  refresh, because every cached server render belongs to a session that no
  longer exists.
- **No row is marked `current` when `userSessionId` is unknown.** Marking the
  first row, or defaulting to true, points at the wrong device on a screen whose
  only job is telling devices apart.
- **A `ConfirmDialog`, not the Epic 67 undo toast** — a revoked session cannot
  be un-revoked, which is the reasoning the `/admin/security` sibling already
  carries. «Revoke» is also the canonical verb `destructive-vocabulary` wants
  for invalidating a credential.
- **The screen shipped with the routes.** API-only was offered and declined: a
  capability nothing mounts is unreachable, which #2844 and #3030 each cost.

## Two things the tests found

- **The loader must take no dependencies.** It first held the rendered error
  STRING in state, which put `t` in the callback's dependency list; a translator
  whose identity changes per render then re-creates the loader and re-fires the
  effect that calls it. The rendered test saw fetch called three times before a
  single click. State now holds a discriminant and the render holds the copy.
- **A mutation SURVIVED, and the test was the problem.** Adding a `?userId=`
  override to the GET left all eleven cases green, because every one of them
  graded the CALL SHAPE on a request that carried no such parameter. The
  property is that no parameter is honoured, so the request has to carry one —
  two cases now do, on both verbs, and the mutation reddens.

## What is NOT claimed

- **No audit row.** The admin path writes `SESSION_REVOKED_BY_ADMIN` through
  `logEvent`, which is tenant-scoped; a person-scoped action has no tenant, and
  filing it against the session's own farm would put a person-scoped act in one
  farm's compliance trail. The `revokedReason` column carries what happened.
- **`revoke-user`'s optional `targetUserId` is untouched** — omitting it still
  revokes the caller and reports success. Fixing it is a contract narrowing, so
  it is #3419 rather than a line in this change.
