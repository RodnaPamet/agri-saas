# Compliance gaps found while writing this pack

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.**
> Measured against the code at `main` on 2026-12-21. Each gap is filed as an
> issue rather than fixed here, because every one is either a policy decision,
> a product change, or a change to the privacy notice text — which this pack
> deliberately does not make.

**Issue state, 2026-12-21.** #3673, #3674, #3676, #3677 and #3678 were closed
by accident and REOPENED the same night: each is open and is the tracker for
its rows below. On 2026-12-28 #3674 and #3678 were finished; the questions they
left for the lawyer are on #3743. #3703 tracks the recipient count (G-14).

| # | Gap | Kind | Issue |
|---|---|---|---|
| G-01 | ~~No record of a DPA with any processor~~ DPAs accepted for Google Cloud, Anthropic, Resend and Sentry (OD38, 2026-12-21). Still open: DPA status for X6–X9, X12–X14 and X18–X21 and X23 in `records-of-processing.md`, and the transfer mechanism (Ch. V) for Anthropic | owner action | #3677 |
| G-02 | Privacy notice never mentions direct messages, nor that the operator can read them (OD6 — the ADR says this must be stated plainly) | notice claim | #3673 |
| G-03 | ~~Privacy notice never mentions AI or Anthropic~~ — the AI section (#3728) names Anthropic, what is sent and the no-training term. Still open: the US transfer mechanism, pending the lawyer | notice claim | #3743 |
| G-04 | Privacy notice's deletion text omits channel posts, which survive erasure in plaintext, readable by every signed-in user | notice claim | #3673 |
| G-05 | Privacy notice does not say erased data persists in backups — nightly dumps 30 days, WAL archive 7–14 days | notice claim | #3673 |
| G-06 | ~~OD20 minimum age 16+ is neither stated in the Terms nor checked at sign-up~~ Superseded by OD33 (18+, 2026-12-21): stated in the Terms (awaiting legal review) and declared at every sign-up; existing accounts asked once behind `auth.age-confirmation` — see `docs/implementation-notes/2026-12-21-age-18-declaration.md` | product + Terms | #3675 |
| G-07 | Trust & safety records: 6 years (OD34), enforced by `dsa-record-retention`, which keeps undecided, undelivered and still-in-force cases (so permanent removals and terminations are kept while in force). `NoticeScore`'s own 90-day period (OD67, owner 2026-12-22) is swept by `personal-data-retention` behind `privacy.retention-notice-scores`: built 2026-12-28, counting only until the owner turns it on | jobs | #3676 |
| G-08 | Periods decided (OD65–OD70). `personal-data-retention` sweeps expired and revoked `UserSession` rows (90 days), `NotificationOutbox` copies (90 days) and the person on `AiUsageEvent` (12 months), each behind its own `privacy.retention-*` flag, all on since 2026-12-23. Direct conversations 24 months after their last message, photos included (OD65, `privacy.retention-direct-messages`), and notice scores (G-07) are built since 2026-12-28 and only COUNT until the owner turns each on. The privacy notice states neither period yet | jobs | #3676 |
| G-09 | ~~`ReferralLead` (name, phone) has no automatic retention~~ — deleted after 180 days since #3696, period stated in the notice | jobs | #3653 (closed) |
| G-10 | Privacy notice silent on public farm/person profiles, referral leads and moderation (snapshots, including since 2026-12-28 a copy of a reported photo or voice note; statements, suspension) | notice claim | #3673 |
| G-11 | ~~`collectDiagnostics` covers the phone only~~ — `collectDiagnosticsWeb` (2026-12-28) names the browser's reports, on since that day (#2212), and the internal account number on the server's | notice claim | #3673 |
| G-12 | Notice scoring has no written LIA — scoring turned OFF until one is signed off (OD32) | policy | #3743 |
| G-13 | ~~No procedure for DSA Art 18 (criminal-offence notification)~~ — draft procedure in `docs/runbooks/dsa-art-18-criminal-offence.md`; the receiving authority and the statement-of-reasons question wait on the lawyer. ~~No method for the Art 24(3) recipient count~~ — method chosen (OD37) | runbook | #3743 |
| G-14 | ~~The OD37 recipient count has no reader~~ — `dsa-recipient-count` records each closed month from November 2026 (first measurable month) and `/admin/usage` shows them and the six-month average. The proxy caveat stays with the lawyer | job + admin read | #3703 |
| G-15 | The controller is «Агрент ООД» (OD35), but `/privacy` still names the previous entity until registration completes. The Terms read the SAME three variables since #3845 (`PRIVACY_CONTROLLER_*`), so they name whoever `/privacy` names; before that they named nobody ("the organisation that runs this deployment"), not the previous entity as this row said. Placeholders listed in `after-registration.md`. **Blocks the national launch** (OD39, `docs/runbooks/launch.md` step 0) | owner action after registration | — (held by the launch runbook) |
| G-16 | One person moderates (OD35) against OD10's "owner plus one deputy": no cover for the 24h notice target when the owner is unavailable. **Known gap, closed AFTER launch — does not block it** (OD40) | owner action, post-launch | — |
| G-17 | Lawyer review of every item this pack flags "lawyer to confirm" / TO CONFIRM — including the linked-enterprise micro result, the DSA article readings, Anthropic's transfer mechanism, the MAU proxy, and the processors whose DPA status is unconfirmed. **Known gap, closed AFTER launch — does not block it** (OD40) | lawyer, post-launch | — |
| G-18 | ~~The monthly restore drill downloaded the newest dump and the WAL archive to a GitHub-hosted runner, outside the EU-only posture `records-of-processing.md` P17 states~~ — moved to Cloud Build in `europe-west1` (owner ruling 2026-12-22). Still open: the workflow's identity can SUBMIT a build, and a build can read the backups, so a holder of that identity could run a different one. Narrowed (one workflow file on `refs/heads/main`, the `production` environment, no bucket role), not removed. **Does not block the launch** — the drill's next run is 1 January | infra | — (`docs/backup-restore.md`, "Where the drill runs") |

**Launch gates.** Of everything in this table, only G-15 (Агрент ООД
registered, and `/privacy` and the Terms naming it) is a hard launch
precondition — step 0 of `docs/runbooks/launch.md`. Step 0 holds one more that
is not a row here, because it is a text to publish rather than a gap in this
pack: the privacy notice describes the social features (OD45, PR #3757, merged
only once the owner and the lawyer approve it). The owner ruled (OD40) that
neither a deputy moderator (G-16) nor the lawyer's review of this pack (G-17)
blocks the launch; that ruling is about the pack, not about the notice text
every new user reads.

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

- **Controller identity.** Settled by OD35: «Агрент ООД» is the controller and
  the DSA provider. What remains for the lawyer is whether the owner's other
  companies are LINKED enterprises whose figures aggregate with Агрент ООД's
  (`dsa-size-determination.md` §3).
- **Terms are an unreviewed draft** and say so in a banner. OD10 already
  requires the review.
- **ЕИК as personal data (OD2).** The public allowlist (OD3) keeps ЕИК off the
  public profile; a self-insured farmer's БУЛСТАТ is still stored (encrypted
  `FarmProfile.eik`, blind-indexed claims). Confirm the basis.
