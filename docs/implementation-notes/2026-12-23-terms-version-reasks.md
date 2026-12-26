# 2026-12-23 — a new Terms version is asked once

Refs #3846.

## Design

The Terms promise «ще Ви попитаме» when they change, and nothing compared the
stored `acceptedTermsVersion`: `termsPending` was `acceptedTermsAt == null`
in all three producers in `src/auth.ts`. Now `isTermsPending` decides:

- never accepted → pending (unchanged);
- accepted a version in `RETIRED_TERMS_VERSIONS` → pending, and the
  `/accept-terms` screen says the terms changed (`isTermsChange`);
- accepted a version this build does not know → NOT pending;
- an acceptance stored without a version reads as `FIRST_TERMS_VERSION`.

The hold is the existing one: the JWT claim, the Edge gate, `session-holds`
and the iPhone's terms screen all read `termsPending` and need no change.

`POST /api/auth/accept-terms` may now replace an acceptance of a retired
version. Its `where` comes from `termsPendingWhere()`, beside the function, so
the write and the claim cannot disagree: keyed on `acceptedTermsAt: null`
alone, a changed-terms hold could never clear.

## Decisions

- **A list of RETIRED versions, not `=== TERMS_VERSION` and not a list of
  accepted ones.** Every production acceptance is `2026-10-07-draft`
  (counted 2026-12-23). Comparing with the current version would ask those
  people now and again at the launch version, so nothing is retired yet. A
  list of ACCEPTED versions fails a rollback twice: an older build would hold
  everybody who accepted the newer version, and its acceptance write would
  replace their newer acceptance with its own draft. Naming retired versions,
  an unknown version passes and is never overwritten.
- **When the version moves.** In the change that ships the text naming
  «Агрент ООД», `TERMS_VERSION` becomes that version and both drafts go into
  `RETIRED_TERMS_VERSIONS`, deployed together with the switch of
  `PRIVACY_CONTROLLER_*`. Everybody is then asked once. This is a hard item
  in launch step 0 and in `after-registration.md`: since #3845 the provider's
  name on `/terms` changes with an environment variable, and without the move
  people would stay recorded against a version that named nobody. Not in this
  change: the text edits here correct sentences and add no obligation.
- **The iPhone.** The released build shows its terms screen whenever the grant
  or a 403 `TERMS_ACCEPTANCE_REQUIRED` says so, reads the version from
  `GET /api/auth/terms`, and sends it back. All of that works unchanged; its
  screen does not yet say "the terms changed" (an agrent-ios follow-up).
- **When a held session notices.** The web `jwt` callback sets the claim at
  sign-in and re-reads it only while pending, so after a bump a web session
  is held at its next sign-in (sessions last at most 14 days). A native
  session is held at its next refresh (15 minutes), because every refresh
  rebuilds claims through `buildSessionClaims`. Re-reading on every web pass
  would add a query to every request for an event that happens a few times a
  year.
