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
| **OD11** | ~~**No AI budget for a self-registered farm until it is verified**, then a cap.~~ **Superseded by OD72 (2026-12-23): a smaller allowance until it is verified.** |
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
| **OD42** | **Superseded by OD75 (2026-12-24), then by OD80.** Launch waits for App Store APPROVAL (2026-12-21). National registration opens only after Apple has approved the iOS build, not when it is submitted. Reason: a national launch sends farmers to the iPhone app, which must be installable when they arrive. `docs/runbooks/launch.md` step 0 carries it. |
| **OD43** | **Public farm pages get an in-product takedown before launch** (2026-12-21). A moderator can take a public farm page down from the console, not only by database access. Reason: until then a published page could be taken down only by direct database access, which no DSA response should depend on. |
| **OD44** | **«Вход с Microsoft» is hidden on web and iOS** (2026-12-21). The Entra app is single-directory (#2140), so the button works for one tenant's accounts only. Reason: a sign-in button that fails for almost everyone who presses it is worse than none. |
| **OD45** | **The privacy notice describes the social features before registration opens** (2026-12-21). Direct messages (including that the operator can read them, OD6), channels, public farm pages, referrals, moderation, backups and AI processing. Reason: disclosure precedes use, the rule #493 set for telemetry; the wording still needs owner and lawyer approval (OD10). |
| **OD46** | **Web channels need report, block and media rendering before launch** (2026-12-21). Reason: the iOS client has these; a web channel without them would leave web users unable to report or block, which the DSA notice duty and P5 rely on. |
| **OD47** | **Referral links go to /start, plus a call-back option, once registration is open** (2026-12-21). While registration is closed the link only collects a call-back request (P10.5). Reason: once anybody may register, sending an invited farmer to a phone call instead of sign-up is a detour; the call-back stays for those who want help. |
| **OD48** | **The rollback rehearsal is a manual rollback on the 2026-12-22 game day** (2026-12-21). A rehearsal launch is opened and closed by hand with `POST /api/admin/launch/rollback`; the automatic guard is NOT forced, because only a real delivery or 5xx breach can trip it (`docs/runbooks/game-day.md`). Reason: the rollback path should be exercised in production by somebody watching it. |
| **OD49** | **Pre-launch hardening: Turnstile secret, worker-heartbeat alert, iOS Sentry secrets, and a mail canary to the DSA contact address** (2026-12-21). Reason: each control exists in code but is inert or unwatched in production until configured. Done on 2026-12-21: the worker-heartbeat uptime alert, whose record `infra/alerts/worker-heartbeat.yml` is in PR #3747, and `MAIL_CANARY_TO` on the VM. Turnstile was ALREADY on: measured 2026-12-23, `TURNSTILE_SECRET_KEY` and `TURNSTILE_SITEKEY` are present in the running app container (names only) and `/api/auth/ui-config` returns a sitekey; a comment on #1191 had measured both on the VM on 2026-10-09. Launch step 5 re-checks it. |
| **OD50** | **P10.4 «Начало» blocks go into the existing web Табло and the iOS «Дом» screen, without "followed farms"** (2026-12-21). «Дом» already shows crop prices and tasks. Reason: no new home screen, and following is not built, so a block for it would be empty for everybody. |
| **OD51** | **«Цени днес» is built** (2026-12-21). Reason: not given with the ruling. |
| **OD52** | **The hub trial is retired** (2026-12-21). Not adopted: the bottom bar stays as it is, and the trial code is removed (#3745). ADR 0003's status is Retired. Reason: not given with the ruling; ask before reopening it. |
| **OD53** | **Farm logo and photos are built with consent v3** (2026-12-21). Reason: a logo or a photograph changes what becomes public, which is the test for bumping `CONSENT_TEXT_VERSION`, so every published farm is asked again. |
| **OD54** | **Channel push is throttled to one per 30 s** (2026-12-21). Reason: not given with the ruling. |
| **OD55** | **Channel auto-hide stays verified-farms-only, and the owner reviews farm claims** (2026-12-21). Reaffirms P9.3d. Reason: «verified» is what stops three throwaway accounts hiding a competitor's post; the threshold becomes reachable as the owner verifies claims, not by lowering it. |
| **OD56** | **The МЗХ key-points summary stays ungated by AI consent** (2026-12-21). Reason: it summarises public ministry text and sends no person's data to the provider, so the 5.1.2(i) consent does not reach it. |
| **OD57** | **P10.6 and P10.7 remain deferred** (2026-12-21). Reason: neither is on the pre-launch list. |
| **OD58** | **P10.10 farm-work budget is a one-off report, not a guard** (2026-12-22). The 5% limit on a drop in journal entries or farm tasks is measured once, 30 days after launch, on the same farms over the 30 days before and after. No guard and no automatic rollback; the verdict goes to the owner. Runbook: `docs/runbooks/farm-work-budget.md`, in PR #3756. |
| **OD59** | **P10.10 under-3-farms regional rule moved** (2026-12-22). It is no longer a v1 hardening check; it is an entry criterion of #3739 (P10.6) and #3740 (P10.7), and applies only once a regional surface ships. |
| **OD60** | **P10.10 5-farmer task test dropped** (2026-12-22). Dropped, not deferred. |
| **OD61** | **P10.10 load check for `GET /dashboard/home` kept** (2026-12-22). `tests/load/dashboard-home.js`, in PR #3753. |
| **OD62** | **P10.4: no second price block on «Табло», and no «Днес в стопанството»** (2026-12-22). «Табло» already shows prices in `MarketTrendsWidget`, which links to «Тенденции»; a second block read from another source could show a different price on the same screen. «Днес в стопанството» repeated the existing tasks and journal cards. P10.4 (PR #3753) carries only «Чакат отговор» and «Активни теми»; the channel strip belongs to the channels work. |
| **OD63** | **A direct message shows the PUBLISHED name plus the farm, or the farm alone; never the account name** (2026-12-22). Reason: `User.name` is private account data and is published nowhere else; a channel post already follows this rule (P9.3). The privacy notice (#3757) states it and must not go live until DMs implement it. |
| **OD64** | **The backup promise is kept and made real** (2026-12-22): after any restore into production, deletions made after the recovery point are re-applied before the service reopens. Reason: the privacy notice (draft, PR #3757) will say deleted data is not brought back; the required runbook step in `docs/backup-restore.md` is in PR #3751. The gap when the old cluster is lost is OD69. |
| **OD65** | **Direct messages are deleted 24 months after a conversation's LAST message** (2026-12-22): the conversation and everything in it, including stored photo bytes. A conversation with no messages counts from its creation; one whose message has an open report is kept; report snapshots are not touched. Reason: Art 5(1)(e) storage limitation for private messages with no ongoing use. #3676. |
| **OD66** | **Channel posts, replies, reactions and mentions are kept as long as the channel exists; no sweep** (2026-12-22). Reason: a channel is a public, searchable record whose threads lose their meaning if earlier posts disappear, and erasure already pseudonymises the author (P5.6b). #3676. |
| **OD67** | **Retention periods approved as proposed** (2026-12-22): `AiUsageEvent` 13 months; `NotificationOutbox` SENT 30 days, FAILED 90; `UserSession` 90 days after expiry or revocation; `NoticeScore` 90 days; `AuditLog`, `OrgAuditLog` and `PlatformAuditLog` indefinitely, because deleting a row inside a hash chain breaks verification of every later entry. One sweep per PR, shipped in dry-run, deleting only after the production dry-run counts are reviewed. #3676. |
| **OD68** | **A DSA case past six years that is still held is kept UNTIL RESOLVED, not for ever** (2026-12-22): undecided, with an undelivered statement of reasons, or still in force (content hidden, account suspended). Held cases are counted and warned about each run, and deleted by the first run after they resolve. Reason: the record is evidence while the decision is still live. #3676, #3755. |
| **OD69** | **The backup re-apply gap is accepted for launch; the deletion ledger is built afterwards** (2026-12-22). After a total loss of the server, deletions from the last minutes before it (up to a day if the continuous archive had also failed) may be unknown, because the old cluster is the only list (OD64). The privacy notice states this exception plainly. Reason: the window is small and a ledger adds a bucket and a key; it is post-launch work, #3762. **Built from 2026-12-28 at the owner's request**; off until its bucket and key exist (`docs/backup-restore.md`, "The deletion ledger"). |
| **OD70** | **Amends OD67 for two kinds** (2026-12-22): `NotificationOutbox` copies are deleted 90 days after sending, SENT and finally FAILED alike (OD67 said SENT 30); `AiUsageEvent` loses its person (`userId` cleared) 12 months after the event, and the row and its token totals are kept, with no deletion at 13 months (OD67 said the row goes at 13). `UserSession` 90 days after expiry or revocation and `NoticeScore` 90 days stand as in OD67. Each kind has its own switch and ships as a dry run. Reason: the outbox is the only record of what a farmer was told by e-mail, and the AI usage totals are the farm's budget record, while the person link is what storage limitation is about. #3676. |
| **OD71** | **Sign-in and registration are Google and Apple only; the password form does not come back** (2026-12-23, #3843). Passkeys stay for existing accounts. While `AUTH_CREDENTIALS_UI_HIDDEN=1`, `/start` registers through Google or Apple and the server gives no account a password (`register/start`, `register/verify`, `forgot-password`, `reset-password` answer `PASSWORD_ACCOUNTS_CLOSED`). Unset, passwords work as before, for self-hosted installs and the E2E suite. The credentials provider and existing password hashes are kept. |
| **OD72** | **A farm that is not verified gets a small monthly AI allowance** (2026-12-23), superseding OD11: 100,000 tokens (`AI_UNVERIFIED_MONTHLY_TOKEN_CAP`), against the full allowance of a verified farm (`AI_MONTHLY_TOKEN_CAP`, 1,000,000). It applies where a platform farm is configured to verify farms, and the platform farm keeps the full allowance. When it is spent the farmer is told the month's budget is used and that a verified farm gets more. |
| **OD73** | **Suspending a person hides ALL their active listings at once, and lifting the suspension restores exactly those** (2026-12-23). Every farm they posted for, in the suspension's own transaction, under a marker of its own (`ExchangeListing.hiddenForSuspensionAt`). A listing the seller had withdrawn, one a moderator removed and one that expired do not come back. An open conversation shows the buyer the existing neutral «unavailable» state. Reason: people kept writing to a seller who could not answer, and a seller suspended for one fraudulent listing kept the others live. #3851. |
| **OD74** | **Joining accounts is built before the national launch** (2026-12-23). A signed-in person can connect Google or Apple to the account they have. A sign-in that already opens another account moves only if that account is empty, which is then closed by the ordinary erasure; accounts with content are never merged. Reason: Apple's «Hide My Email» gives a farmer who already has an account a second, empty one that they could not get out of. #3741. |
| **OD75** | **Superseded by OD80 (2026-12-26).** The launch does NOT wait for the App Store (2026-12-24, replaces OD42). The iOS app stays on TestFlight for now and has never been submitted to the App Store; the owner decides later when it is. National registration opens on the web, which Android also uses, and iPhone users get the web or the public TestFlight link. Accepted limits: 10,000 external testers, and a build stops working 90 days after its upload, so a new one must be uploaded before that. `docs/runbooks/launch.md` step 0 carries the check. |
| **OD76** | **A farm is verified by its ЕИК or by its УРН** (2026-12-24, adds to OD2). A farmer who is a natural person has no ЕИК and could not be verified at all. For a УРН the farmer shows by email an official document with the number and the name, with the ЕГН covered; staff compare and press verify, and Agrent records only which KIND of document was seen, never a copy or another number from it. Either number makes the farm verified for everything that asks. One УРН has one verified farm; a second claim goes to dispute, and staff can put a disputed claim, or a confirmed УРН, back in the queue with a reason. ЕГН is still never collected: one typed as a УРН is refused and kept nowhere. The exact length of a УРН could not be confirmed officially, so any number of 4 to 20 digits is accepted. #3862. |
| **OD77** | **One price for a crop on every page: ZarnoBorsa first, the typed price second** (2026-12-26, replaces «a typed price always wins», #1587). ZarnoBorsa's Bulgarian farm price stands while it is at most 7 days old; then the price typed in Админ → Цени until it is cleared; then the best feed, МЗХ before the EU. The website, the iPhone, the calculator and the assistant use the same rule. #3982, agrent-ios#947. |
| **OD78** | **A public-page image nothing uses is deleted for good after 30 days** (2026-12-26). The 30 days count from when it stopped being used, not from the upload. It covers logos, photos and the small copies made from them, and keeps a farm's images while its page is in an undecided report or removed by a moderator. The job counts first; the owner turns the deletion on after reading a count. #3806. |
| **OD79** | **The assistant opens the form for a spray whose pest was not said** (2026-12-26, replaces the 2026-11-17 ruling for the pest only). The field is left empty and the farmer is asked to fill it in before saving; everything else a treatment needs is still asked for. #3984. |
| **OD80** | **Registration opens after the iPhone app is published in the App Store** (2026-12-26, replaces OD75). Published, not only approved: a farmer who hears of Agrent must be able to install it. From then on updates go out once a night, urgent fixes excepted (#3992); until then every merge publishes as before. `docs/runbooks/launch.md` step 0 carries the check. |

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
