# Compliance gaps found while writing this pack

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.**
> Measured against the code at `main` on 2026-12-21. Each gap is filed as an
> issue rather than fixed here, because every one is either a policy decision,
> a product change, or a change to the privacy notice text — which this pack
> deliberately does not make.

| # | Gap | Kind | Issue |
|---|---|---|---|
| G-01 | No record of a DPA (Art 28) or transfer mechanism (Ch. V) with any processor | owner action | #3677 |
| G-02 | Privacy notice never mentions direct messages, nor that the operator can read them (OD6 — the ADR says this must be stated plainly) | notice claim | #3673 |
| G-03 | Privacy notice never mentions AI, Anthropic, or the transfer of photos and notice text to the US | notice claim | #3674 |
| G-04 | Privacy notice's deletion text omits channel posts, which survive erasure in plaintext, readable by every signed-in user | notice claim | #3673 |
| G-05 | Privacy notice does not say erased data persists in 14-day backups | notice claim | #3673 |
| G-06 | ~~OD20 minimum age 16+ is neither stated in the Terms nor checked at sign-up~~ Superseded by OD33 (18+, 2026-12-21): stated in the Terms (awaiting legal review) and declared at every sign-up; existing accounts asked once behind `auth.age-confirmation` — see `docs/implementation-notes/2026-12-21-age-18-declaration.md` | product + Terms | #3675 |
| G-07 | No retention period for `ContentReport`, `ReportSnapshot`, `ModerationAction`, `StatementOfReasons`, `NoticeScore` — the Art 17(3)(b) basis needs an end | policy + jobs | #3676 |
| G-08 | No retention period for DMs, channels, `AiUsageEvent`, `NotificationOutbox`, audit logs | policy + jobs | #3676 |
| G-09 | `ReferralLead` (name, phone) has no automatic retention | jobs | #3653 (already open) |
| G-10 | Privacy notice silent on public farm/person profiles, referral leads and moderation (snapshots, statements, suspension) | notice claim | #3673 |
| G-11 | `collectDiagnostics` says reports are "not linked to your account" (true of iOS); the server-side Sentry init sets an opaque user id | notice claim | #3673 |
| G-12 | Notice scoring (shadow) sends notice text to Anthropic on Art 6(1)(f) with no written LIA | policy | #3674 |
| G-13 | No procedure for DSA Art 18 (criminal-offence notification); no method for the Art 24(3) recipient count | runbook | #3678 |

## Claims in the privacy notice that were checked and DO match the code

Recorded so the next review does not redo them.

- `protectEncryption` — sensitive free-text and contact fields are encrypted at
  rest (`src/lib/security/encrypted-fields.ts`). True; but see G-02 for what a
  reader may infer from it.
- `protectIsolation` — farm data isolated by Postgres RLS, FORCEd. True for
  tenant tables. DMs and channels are tenantless and are isolated per person,
  not per farm; the sentence does not claim otherwise.
- `deleteRequest` — sessions revoked and listings hidden at once, 30-day grace
  (`DELETION_GRACE_DAYS`). Enforced since #1655 and guarded by
  `privacy-notice-freeze-is-enforced`.
- `deleteIncomplete` — reports filed stay linked; audit logs never rewritten.
  Guarded by `privacy-notice-matches-erasure`.
- `keepRequests`, `keepInsurance`, `keepUsage`, `keepPositions` — rendered from
  the same constants the sweeps run on.
- `exportBody` — the export includes messages, notices, statements, enquiries
  and blocks, and excludes credentials and blocks made against the person.
  Matches `EXPORTED_MODELS`.

## Not gaps, but for the lawyer

- **Controller identity.** `/privacy` names the controller from
  `PRIVACY_CONTROLLER_NAME`. Whether that entity is also the DSA provider, and
  whether linked enterprises exist, decides `dsa-size-determination.md`.
- **Terms are an unreviewed draft** and say so in a banner. OD10 already
  requires the review.
- **ЕИК as personal data (OD2).** The public allowlist (OD3) keeps ЕИК off the
  public profile; a self-insured farmer's БУЛСТАТ is still stored (encrypted
  `FarmProfile.eik`, blind-indexed claims). Confirm the basis.
