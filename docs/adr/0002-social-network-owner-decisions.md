# ADR 0002 — Owner decisions for Agrent as a social network

- **Status:** Accepted
- **Date:** 2026-10-01
- **Context:** the 12-phase roadmap (#1203), based on an 18-agent review of
  `agri-saas` main `97b9e0a` and `agrent-ios` master `55c79e3`
- **Supersedes nothing.** ADR 0001 exists twice under that number
  (`0001-product-identity.md`, `0001-ui-primitive-stack.md`); this file does not
  renumber them.

## Why this ADR exists

The roadmap was delivered as a file outside both repositories, and twenty-two of
its decisions are the owner's rather than the plan's. A decision that lives only
in a plan nobody committed is a decision that gets re-litigated — or worse,
quietly reversed by someone who never knew it was made. This records them where
the code is.

**These are the owner's rulings, not recommendations.** Where an entry carries
reasoning, the reasoning is recorded so a future reader can tell whether a
changed circumstance should reopen it.

## The decisions

| # | Decision |
|---|---|
| **OD1** | **A person speaks, with their farm as a badge** — «Иван Петров · ЗК Победа ✓ · обл. Добрич». Exchange deal threads stay farm-to-farm. |
| **OD2** | **The farm ID is ЕИК/БУЛСТАТ with checksum**, for legal entities and sole traders. Natural-person farmers register with no public ID. **ЕГН is never collected.** Staff verify against a registry extract or ОДЗ card. Only VERIFIED claims are unique; a duplicate goes to dispute. |
| **OD3** | **Public:** name, handle, logo/cover, bio, oblast, crops, size band, verified seal, opted-in listings. **Never public:** ЕГН, УРН, address, exact hectares, parcels. Default members-only; search-engine indexing is a separate opt-in. |
| **OD4** | **Apple:** finish the TestFlight setup, create an APNs .p8 key and a Sign in with Apple service ID. |
| **OD5** | **MECHANISATOR role gets no social features in v1.** |
| **OD6** | **Chat bodies encrypted at rest under the global key. No end-to-end encryption**, so moderation stays possible. |
| **OD7** | **Offline sending queues in memory only**, shown as «Чака сигнал». |
| **OD8** | **Follow the system theme**, plus a high-contrast «Слънце» theme. One gold brand colour; remove the leftover orange and navy. |
| **OD9** | **Fix the vocabulary now** (Борса, Тенденции). **Decide the five tabs only after 30 days of usage data.** |
| **OD10** | **Moderation is the owner plus one deputy.** 24h for DSA notices, 48h for farm claims. A lawyer reviews Terms and Privacy. |
| **OD11** | **No AI budget for a self-registered farm until it is verified**, then a cap. |
| **OD12** | **Listings link to the farm profile only via a per-listing opt-in, off by default.** |
| **OD13** | **Members of verified farms may DM directly.** Everyone else lands in «Заявки» and gets one message until accepted. |
| **OD14** | **Beta cohort:** the owner's farm plus one test farm, then 15–25 recruited farms across 3–4 oblasti. |
| **OD15** | **Profiles are `noindex` by default.** |
| **OD16** | **Chat recovery point: 24h during beta**; WAL archiving before national launch. |
| **OD17** | **Channels in v1 are official only:** 15 crops, 28 oblasti, plus #субсидии #техника #вредители-и-болести #пазар #времето #помощ. |
| **OD18** | **Push for DMs.** Channels notify on mentions and replies only. Quiet hours 22:00–06:00 — see OD18a. |
| **OD19** | **Read receipts on by default and SYMMETRIC** — turning «Видяно» off also hides others' receipts from you. |
| **OD20** | ~~**Minimum age 16+.**~~ **Superseded by OD33 (2026-12-21): minimum age is 18.** |
| **OD21** | **Import the Търговски регистър CC0 dump** to show the registered name as the user types their ЕИК. |
| **OD22** | **No permanent staging.** Runtime flags with cohorts, and a throwaway VM for load tests. |

## Clarifications

A clarification is the owner answering a question this file left open, dated
and recorded here rather than argued again. It does not change a ruling.

### OD18a — quiet hours cover ALL push, and are not per-user

**Asked:** 2026-10-21, building P7.5 (#1994). **Ruled:** the same day.

OD18's row is headed "Push for DMs" and its third sentence gives the window
with no scope of its own, so two readings were available: quiet hours bound
only DM and channel push, or all of it. The difference is a product one — a
task assigned at 23:00 either buzzes the assignee's phone or waits until 06:00
— and it decided the SCHEMA, because a window that is the same for everybody
needs no columns while a per-user one needs two.

**The ruling:** quiet hours apply to every push the product sends, and the
window is fixed at 22:00–06:00 rather than configurable per person.

Two consequences recorded with it, both ruled the same day:

- **A suppressed push is delivered when the window ends, not dropped.** As ONE
  summary rather than one banner per notification — ten held overnight must not
  become ten buzzes at 06:00, which is the pile-up quiet hours exists to
  prevent, moved six hours.
- **Only what the window suppressed counts toward that summary.** A
  notification created at 21:00 already pushed normally, so including it would
  buzz a second time about something the person may have read and dismissed.

Quiet hours never suppress the in-app row. The bell is how somebody finds out
about anything they were not interrupted for, so the only thing the window
moves is the interruption. `resolve-delivery.ts` carries that as an
unconditional `inApp: true`.

## Rulings of 2026-12-20

Answered while planning the rest of the roadmap (#1203). They are numbered
on from OD22, so earlier numbers still mean what they meant.

| # | Decision |
|---|---|
| **OD23** | **`AgriEvent` rows are curated by the owner in a platform console** (#3078). There is no import from an outside feed. |
| **OD24** | **P6.7 is the share kit only** (#2772): the share sheet, Viber, WhatsApp, copy link, QR and a printable card. **No `/go` resolver.** |
| **OD25** | **Sign in with Apple on the web is enabled** with keys the owner supplied (OD4's service ID, now live). |
| **OD26** | **Public-profile adoption comes from a publish prompt in onboarding** (#2782). It is not left to referrals alone. |
| **OD27** | **The P10 bottom-bar hubs are chosen from usage evidence**, presented to the owner as two options. OD9 still applies: no hub decision without the data. |
| **OD28** | **P10 covers referrals through Viber and AI photo hints.** «Near you» and regional disease cards are deferred. A referral never joins anyone automatically. |
| **OD29** | **Launch opens all of Bulgaria at once**, not oblast by oblast. Rollback to the cohort is automatic when a launch threshold is crossed. **Amended by OD41: not when the notice queue is the only one.** |
| **OD30** | **WAL archiving is approved**, which settles OD16's condition for the national launch. |

## Rulings of 2026-12-21

Answered while writing the P11.4 compliance pack (#1202, `docs/compliance/`).

| # | Decision |
|---|---|
| **OD31** | **No DPO is appointed.** Data-protection requests go to the privacy contact role named on `/privacy` (`PRIVACY_CONTACT_EMAIL`). |
| **OD32** | **DSA notice scoring (P5.5b) is OFF** until the lawyer signs off a legitimate-interest assessment. It is gated on the runtime flag `moderation.notice-score`, default OFF. |
| **OD33** | **Minimum age is 18**, superseding OD20. A required «Потвърждавам, че съм навършил 18 години» declaration at sign-up, recorded with a timestamp; no date of birth is collected. Existing users confirm once, behind a runtime flag the owner turns on (#3675). |
| **OD34** | **DSA trust & safety records are kept for 6 years**: `ContentReport`, `ReportSnapshot`, `ModerationAction`, `StatementOfReasons` (#3676). Other retention periods are still open. |
| **OD35** | **The operator and data controller is a new company, «Агрент ООД»**, registration in progress. Its ЕИК, address and ДДС number are placeholders until then (`docs/compliance/after-registration.md`). The live `/privacy` keeps its current `PRIVACY_CONTROLLER_*` values until registration completes. **The owner alone is the moderator and the DSA contact point**, recorded as a role (the managing director / owner), which narrows OD10's "owner plus one deputy" for now. |
| **OD36** | **Агрент ООД is a MICRO enterprise** (< 10 staff, turnover / balance sheet ≤ €2m), so the DSA Art 19 exemption applies; Arts 11, 12, 16, 17, 18 and 24(3) still do (`docs/compliance/dsa-size-determination.md`). |
| **OD37** | **Average monthly active recipients (Art 24(2) method)**: distinct signed-in accounts with any authenticated activity in a calendar month, averaged over six months, from the usage events already recorded. Anonymous visitors are not counted. |
| **OD38** | **Processors with DPAs accepted:** Google Cloud, Anthropic (standard commercial API terms — NOT zero data retention), Resend (EU region), Sentry (EU region). |
| **OD39** | **The national launch waits until Агрент ООД is registered** and `/privacy` and the Terms name it — a hard precondition in `docs/runbooks/launch.md`. |
| **OD40** | **Linked enterprise and launch gates.** The owner controls «Инфлект» ЕООД (>50%), a linked enterprise; combined, the two are still MICRO. Neither a deputy moderator nor the lawyer's review of the compliance pack blocks the launch — both are known gaps closed after it. The only P11.4 launch precondition stays OD39. |
| **OD41** | **A stale DSA notice queue alone does not close the launch**, amending OD29. When the oldest unhandled notice is the ONLY crossed threshold, platform staff get one backlog email and registration stays open. Delivery p95 or the `/api/social/**` error rate still rolls the launch back, with or without the queue. Reason: the notice form is public and anonymous, so one notice left for a day could otherwise close registration nationally, and a stale queue needs a moderator rather than a closed door (#3730). |

## Consequences worth stating

**OD2 is the one with legal force.** ЕГН legally cannot be the sign-in identifier
(ЗЗЛД чл.25ж), and since 2022 more than 300,000 self-insured farmers hold a
9-digit БУЛСТАТ — so **ЕИК can itself be personal data**. "Use ЕИК, never ЕГН" is
therefore not a clean split between corporate and personal identifiers, and the
public-field allowlist in OD3 is what keeps it lawful rather than the choice of
identifier alone.

**OD2 also means registration cannot be automatic.** No public API proves a person
controls a farm, so a claim needs verification and a dispute path — which is why
P3 carries a staff verification console and `FarmIdentityClaim` is unique only
where `status='VERIFIED'`.

**OD9 and OD22 both defer to measurement.** The five tabs wait for 30 days of
usage data (P0.5 starts that clock; P10 consumes it), and there is no staging
environment to validate on — cohorted runtime flags are the substitute. Both
decisions make **P0.4 and P0.5 load-bearing for the whole plan** rather than
merely first.

**OD6 is a deliberate trade against the user.** Bodies are encrypted at rest but
not end-to-end, so the operator can read them. That is the price of being able to
moderate, and it should be said plainly in the privacy notice (P3.1) rather than
implied by omission.

**OD19's symmetry is a product constraint, not a UI detail.** "Off also hides
others' receipts from you" has to be enforced server-side, or a client can keep
reading receipts while withholding its own.

## Status of the decisions in code

Do not read implementation status from this file. Most of P0–P9 has shipped
since it was written. Status is tracked per phase on #1191 (P0) through #1202
(P11), indexed at #1203; that is where to check.
