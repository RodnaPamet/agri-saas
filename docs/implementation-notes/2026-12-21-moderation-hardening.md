# 2026-12-21: moderation and platform-console hardening (P11.9)

## Design

Five independent fixes to the trust & safety and platform-key surfaces.

- **One decision per notice.** `actOnNotice` refuses a notice that is already
  ACTIONED or REJECTED with 409 `NOTICE_ALREADY_DECIDED`. There is a pre-check
  for a clean answer and a conditional `updateMany` inside the transaction for
  the race. The console refreshes its queue on that code instead of showing a
  generic failure.
- **Hidden listings are not snapshotted.** The LISTING capture uses the
  marketplace's visibility predicate. A row that exists but is hidden records
  `SUBJECT_NOT_VISIBLE` with an empty body.
- **One platform-key door.** Nine routes that still called
  `verifyPlatformApiKey` inline now use `platformKeyGate`. The attribution guard
  refuses a direct call under `src/app/api`.
- **Sentry header redaction.** The platform admin key and the inbound signature
  headers are added, and matching is case-insensitive.
- **Keyed console GETs are bounded.** The flag console, its cohorts and the
  launch console now call `enforceRateLimit` after the gate at
  `API_READ_LIMIT`.

## Decisions

- **API_READ_LIMIT, not LOGIN_LIMIT, for the consoles.** These routes were
  exempt because an operator polls them during an incident, and a 15-minute
  lockout there is the harm. A ceiling of 120 a minute with no lockout keeps
  that argument intact and still bounds a leaked key.
- **`SUBJECT_NOT_VISIBLE` rather than `SUBJECT_NOT_FOUND`.** The row exists,
  and the moderator should be able to tell "hidden when reported" from "never
  existed". The notifier's response is `{id, status}` either way.
- **`updateMany` with a status filter, not a row lock.** One statement covers
  the race. A count of 0 is the refusal, and the transaction rolls back before
  any action row or statement exists.
