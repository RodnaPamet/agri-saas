# DSA size determination — micro or small enterprise

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.**
> The figures that decide this are the owner's and are left as blanks
> (`____`). The legal reading of Arts 15, 19 and 29 below is a summary for the
> lawyer to check, not a conclusion.

| | |
|---|---|
| Provider | «Агрент ООД» (Agrent OOD) — owner ruling 2026-12-21 (OD35), registered on 30 December 2026 |
| ЕИК | 209091722 |
| Registered address | shown on the live `/privacy` page; deliberately not kept in this public repository (`deploy/env.prod.example`) |
| ДДС number | BG209091722 — not to be used yet: VIES answered "not valid" on 2026-12-31. The company number exists from registration; the ДДС registration is separate (НАП) |
| Determination date | 2026-12-21 (owner's declaration, OD36) |
| Reference period | none closed yet — a newly established enterprise; see §2 |
| Prepared by / reviewed by | ____ / ____ |

## 1. What kind of service Agrent is under the DSA

| Question | Reading from the code | Consequence |
|---|---|---|
| Intermediary service? | Yes — it stores information provided by recipients (listings, posts, messages, profiles). | Chapter III Section 1 applies (Arts 11–15). |
| Hosting service (Art 3(g)(iii))? | Yes. | Section 2 applies (Arts 16–18): notice and action, statements of reasons, notifying suspected criminal offences. **No size exemption.** |
| Online platform (Art 3(i))? | **Likely yes.** Channels are readable by every authenticated user and are joined without the author's say (P9); public farm profiles are on the open web (P6); exchange listings are visible to every farm. Direct messages alone would not make it one — interpersonal communication is not dissemination to the public. | Section 3 (Arts 19–28) applies **unless** the micro/small exemption below holds. |
| Marketplace allowing consumers to conclude distance contracts with traders (Section 4)? | **TO CONFIRM (lawyer).** The exchange is farm-to-farm; whether a natural-person farmer buying through it is a "consumer" decides this. | Section 4 (Arts 29–32) applies unless the same exemption holds. |
| Very large (≥45 million average monthly active recipients in the EU)? | No — orders of magnitude below. | Section 5 does not apply. |

## 2. The thresholds — Commission Recommendation 2003/361/EC

Applied through DSA Art 19(1) and Art 29(1).

| Category | Staff headcount (AWU) | AND annual turnover | OR annual balance-sheet total |
|---|---|---|---|
| **Micro** | < 10 | ≤ €2 million | ≤ €2 million |
| **Small** | < 50 | ≤ €10 million | ≤ €10 million |
| Medium | < 250 | ≤ €50 million | ≤ €43 million |

Rules that matter here:

- **Linked and partner enterprises are added in** (Annex, Art 3 and Art 6). The
  same owner runs other products — another product's VM shares this GCP
  project and a third shares this host (`CLAUDE.md`, "Production VM"). If those
  products sit in the **same legal entity, or in entities linked through
  >50% control**, their staff and money count toward Agrent's figures.
  **TO CONFIRM (owner):** the corporate structure.
- **Status changes only after two consecutive accounting periods** over or
  under a ceiling (Annex Art 4(2)).
- **Losing the status keeps the exemption for 12 months** after it is lost
  (DSA Art 19(1) second subparagraph), unless designated very large.

- **A new enterprise has no closed accounts.** The Recommendation's Annex
  (Art 4(3)) has a newly established enterprise use bona fide estimates made
  during the financial year. The owner's declaration below is that estimate,
  starting from 30 December 2026.

## 3. The owner's figures

| Figure | Year ____ | Year ____ | Source |
|---|---|---|---|
| Staff headcount, annual work units (incl. linked/partner enterprises) | ____ | ____ | payroll / НОИ |
| Annual turnover (€) | ____ | ____ | annual financial statements |
| Annual balance-sheet total (€) | ____ | ____ | annual financial statements |
| Linked or partner enterprises included | ____ | ____ | Търговски регистър |
| Average monthly active recipients in the EU (DSA Art 24(2) method, last 6 months) | ____ | — | see §6 |

**Owner's declaration (OD36, 2026-12-21): MICRO** — fewer than 10 staff, and
turnover / balance-sheet total ≤ €2 million. The yearly figures above stay
blank until the first financial year closes.

**Linked-enterprise test (owner's stated fact, OD40, 2026-12-21).** The owner
controls one other company by more than 50%: «Инфлект» ЕООД. Under the Annex
(Art 3(3) and Art 6(2)) that makes it a LINKED enterprise, so 100% of its staff,
turnover and balance-sheet total are added to Агрент ООД's. The owner states
that the two COMBINED are still micro:

| Test (combined Агрент ООД + Инфлект ЕООД) | Ceiling (micro) | Owner's statement |
|---|---|---|
| Staff headcount (AWU) | < 10 | below |
| Annual turnover | ≤ €2 million | at or below — **or** |
| Annual balance-sheet total | ≤ €2 million | at or below |

The figures behind the statement are the owner's and are not in this public
repository. A lawyer can check the result from Инфлект ЕООД's filed annual
accounts (Търговски регистър) plus Агрент ООД's first-year estimate. That check
is a known gap to close AFTER launch (G-17); it does not block the launch
(OD40).

**Result:** ☒ micro ☐ small ☐ neither — declared by the owner for the linked
group, 2026-12-21; lawyer's check ____ on ____ (post-launch, G-17)

## 4. What the exemption removes — if micro or small

**Not re-verified against EUR-Lex on 2026-12-21:** the session that recorded
OD36 could not reach `eur-lex.europa.eu` or the Commission's DSA pages (blocked
by its network), so the article readings below are this pack's summary, not a
fresh quote. The lawyer should read Arts 15(2), 19 and 29 against the Official
Journal text. The owner's own list of what still applies — Arts 11/12, 16, 17
and 24(3) — matches this table.

Per Art 19(1), Section 3 does not apply **except Art 24(3)**; per Art 29(1),
Section 4 does not apply. Art 15(2) removes the Art 15 transparency report.
**Lawyer to confirm each line.**

| Obligation | Applies anyway? | Agrent today |
|---|---|---|
| Art 11–12 points of contact (authorities, recipients) | **Yes** | the managing director / owner of Агрент ООД is the single point of contact (OD35). `/dsa-contact`, `DSA_CONTACT_EMAIL` PRESENT since 2026-10-13 (`docs/runbooks/dsa-moderation-contact.md`); not yet a role mailbox (#1760) |
| Art 14 terms and conditions, incl. moderation policy | **Yes** | `/terms` — an unreviewed draft (banner says so); OD10 lawyer review pending |
| Art 15 transparency report | **No** (Art 15(2)) | template in this folder, for voluntary publication |
| Art 16 notice and action | **Yes** | `/api/public/notices` (anonymous) and `/api/social/reports`; decided by the owner as sole moderator (OD35) |
| Art 17 statement of reasons | **Yes** | `StatementOfReasons`, `statement-dispatch` every 10 minutes, in the recipient's language |
| Art 18 notifying suspicion of criminal offences | **Yes** | no code path — a manual procedure is needed (gap G-13) |
| Art 20 internal complaint handling | No | not built |
| Art 21 out-of-court dispute settlement info | No | not built |
| Art 22 trusted flaggers | No | not built |
| Art 23 measures against misuse | No | suspension exists anyway (P5.9) |
| Art 24(1) extra report items; 24(2) publishing average monthly active recipients; 24(5) submitting statements to the DSA Transparency Database | No | not built |
| **Art 24(3)** giving the recipient number to the DSC / Commission **on request** | **Yes** | needs a counting method (§6) |
| Art 25 dark patterns, 26 advertising, 27 recommender transparency, 28 minors | No | — but Art 28 aside, GDPR and consumer law still apply to minors (see DPIA R10) |
| Arts 30–32 trader traceability, compliance by design, informing consumers | No | — |

**TO CONFIRM (lawyer):** the Commission's position on whether micro and small
platforms must still publish average monthly active recipients under Art 24(2).
Art 19(1) as written exempts them from all of Section 3 except Art 24(3); the
point should be settled before launch rather than assumed.

## 5. If the status is lost

Crossing a ceiling for two consecutive periods, plus the 12-month run-off,
turns on Arts 20–28 and the Art 15 report. The ones with the longest build
time in this codebase are Art 20 (an appeal flow with its own UI and audit) and
Art 24(5) (submitting every statement of reasons to the EU database). Plan for
both a year ahead.

## 6. Counting average monthly active recipients (for Art 24(3))

**Not computable from the trust & safety tables.** Options in this codebase,
for the owner to choose:

- `UsageEvent` — distinct `userId` per calendar month, averaged over six months.
  Retained only 90 days (`USAGE_EVENT_RETENTION_DAYS`), so a six-month average
  needs monthly figures recorded as they occur.
- `UserSession.lastActiveAt` — distinct `userId` whose session was active in
  the month. Revoked and expired rows must be kept long enough to count.
- Anonymous visitors to `/f/{handle}` are recipients too and are not counted by
  either; the Commission's guidance on counting them should be read.

**Method chosen (owner, OD37, 2026-12-21):** distinct signed-in accounts with
any authenticated activity in a calendar month, averaged over the six months
before the request. Source: the usage events already recorded (`UsageEvent`,
names in `USAGE_EVENT_NAMES`, `src/app-layer/telemetry/usage-events.ts`),
grouped by the SERVER clock `receivedAt`. Anonymous visitors are not counted.

Two facts about that source, measured from the code:

- **It is a proxy for "any authenticated request", not a log of them.** A
  `UsageEvent` is written when a signed-in client reports a screen or an action
  (`userId` taken from the session); a request that reports nothing — an API
  call from a script, a background refresh — leaves no row. The lawyer should
  confirm the proxy is an acceptable "authenticated activity" reading.
- **The table cannot hold six months, so each month is RECORDED as it
  closes.** Rows are deleted after 90 days (`USAGE_EVENT_RETENTION_DAYS`).
  The `dsa-recipient-count` job (#3703) writes one `DsaMonthlyRecipients` row
  per closed Sofia calendar month — a count only, no ids — while every event
  of that month still exists, and `/admin/usage` on the platform tenant shows
  the recorded months and, once six exist, their average.
- **The first measurable month is November 2026.** `UsageEvent` began on
  2026-11-01, so earlier months were not recorded and are not counted as
  zero. A month with no events at all is logged and left unrecorded rather
  than stored as 0. So the first six-month average exists after April 2027
  closes; a request before then is answered with the months that exist and
  their number.
