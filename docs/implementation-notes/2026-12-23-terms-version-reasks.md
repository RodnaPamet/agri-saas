# 2026-12-23 — a new Terms version is asked once

Refs #3846.

## Design

The Terms promise «ще Ви попитаме» when they change, and nothing compared the
stored `acceptedTermsVersion`: `termsPending` was `acceptedTermsAt == null`
in all three producers in `src/auth.ts`. Now `isTermsPending` decides:

- never accepted → pending (unchanged);
- accepted a version not in `ACCEPTED_TERMS_VERSIONS` → pending, and the
  `/accept-terms` screen says the terms changed (`isTermsChange`);
- an acceptance stored without a version reads as `FIRST_TERMS_VERSION`.

The hold is the existing one: the JWT claim, the Edge gate, `session-holds`
and the iPhone's terms screen all read `termsPending` and need no change.

`POST /api/auth/accept-terms` may now replace an acceptance of a retired
version. Its `where` comes from `termsPendingWhere()`, beside the function, so
the write and the claim cannot disagree: keyed on `acceptedTermsAt: null`
alone, a changed-terms hold could never clear.

## Decisions

- **A list, not `=== TERMS_VERSION`.** Accounts today hold `2026-10-07-draft`
  or `2026-12-21-draft`. Comparing with the current version alone would ask
  the October people now and again at the launch version. Both stay listed;
  the 18+ change of 12-21 is asked by the age hold already.
- **When the version moves.** Proposed: in the change that ships the reviewed
  text naming «Агрент ООД» (OD10 / launch step 0), `TERMS_VERSION` becomes
  that version and the list becomes `[TERMS_VERSION]`. Everybody is then asked
  once. Not in this change: the text edits here (#3845) correct sentences and
  do not add an obligation.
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
