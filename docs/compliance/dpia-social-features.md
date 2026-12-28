# DPIA — Agrent social features (GDPR Art 35)

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.**
> Written 2026-12-21 from the code at `main`. Facts that cannot be verified from
> the repository are marked **TO CONFIRM**; figures only the owner can supply
> are blanks (`____`). Nothing here has been reviewed by a lawyer or consulted
> with the CPDP (КЗЛД).

| | |
|---|---|
| **Controller** | **«Агрент ООД»**, ЕИК [ЕИК — registration in progress] (owner ruling 2026-12-21, OD35) — the controller for every feature in scope. The live `/privacy` still names the previous entity from `PRIVACY_CONTROLLER_NAME` until registration completes; see [`after-registration.md`](after-registration.md) |
| **Moderator / DSA contact point** | the managing director / owner of Агрент ООД, alone (OD35) |
| **DPO** | none appointed (OD31). Requests go to the privacy contact role on `/privacy` (`PRIVACY_CONTACT_EMAIL`). Lawyer to confirm Art 37 does not require one |
| **Assessor** | ____ |
| **Scope** | direct messages, channels, public farm and person profiles, the AI photo hint, referrals and referral leads, trust & safety (notices, moderation, statements of reasons, suspension, notice scoring) |
| **Out of scope** | farm records (journal, parcels, tasks, leases) — assessed separately if needed; they are tenant data and not part of the social roadmap |
| **Review date** | before national launch (OD29), then annually or on any change listed in §9 |

## 1. Why a DPIA

Art 35(1) requires one where processing is "likely to result in a high risk".
Against the EDPB criteria (WP248 rev.01), the social features meet several at
once, which is the usual threshold for doing one:

| EDPB criterion | Present? | Where |
|---|---|---|
| Evaluation or scoring | **Yes** | `notice-score` would ask a model to score each DSA notice for abuse likelihood — **OFF by OD32** until an LIA is signed off (shadow mode, §3.6) |
| Innovative use of technology | **Yes** | AI photo hint and notice scoring send content to a third-party large language model |
| Data concerning vulnerable data subjects | **Not intended** | minimum age is 18 (OD33, superseding OD20); every new account declares it at sign-up, and existing accounts are asked once behind `auth.age-confirmation` (#3675). A declaration is not verification |
| Large scale | **Not yet** | national launch (OD29) opens all of Bulgaria; recipient numbers are ____ |
| Matching or combining datasets | **Partly** | referral attribution links a person's code to farms that later register |
| Communications content | **Yes** | DMs and channel posts are content of communications between natural persons |
| Data processed outside the EU | **Yes** | Anthropic, and other processors **TO CONFIRM** (§6) |
| Systematic monitoring | No for the social features (machine positions are out of scope here) |

**TO CONFIRM (lawyer):** whether the CPDP's published list of processing
operations requiring a DPIA (Art 35(4)) names any of these operations
specifically.

## 2. Description of the processing

### 2.1 Direct messages (P8)

- **What:** one-to-one conversations between two people
  (`Conversation`, `ConversationParticipant`, `DirectMessage`,
  `MessageReaction` in `prisma/schema/social.prisma`). A message may carry text,
  one photo (`attachmentKey`/`attachmentMime`), and a link card fetched by the
  server (`linkUrl`, `linkTitle`, `linkDescription`).
- **Who:** members of verified farms, writing as that farm, may message directly
  (since #3859; such a conversation shows its opener no «Видяно» until the other
  person has written in it); everyone else lands
  in a request bucket and gets one message until accepted (OD13). Exactly two
  participants per conversation (`p8-9-hardening` asserts it).
- **Read receipts:** «Видяно» with its hour, on by default and symmetric (OD19):
  whoever turns it off in «Профил» neither shows nor sees it. Recorded once per
  message read, only while both have it on; never for a request or across a
  block, and never when somebody was last online.
- **Gate:** runtime flag `social.direct-messages`, default OFF.
- **Storage:** Postgres on the `agrent` VM; photos on the VM's disk
  (`STORAGE_PROVIDER: local` in `deploy/docker-compose.vm.yml`).

### 2.2 Channels (P9)

- **What:** 49 official channels (15 crop/input, 28 oblast, 6 topic; OD17), posts,
  replies, reactions and @mentions (`Channel`, `ChannelMembership`,
  `ChannelPost`, `ChannelPostReaction`, `ChannelPostMention`). Posts may carry
  an attachment (photo or voice, `attachmentDurationMs`). Machine-written
  "cards" (news, listings, schemes, events) are also posts.
- **Who:** any authenticated person may READ any channel; only members may
  post (`channel_post_insert` RLS policy). This makes channels dissemination to
  the public within the platform.
- **Mentions:** a member is found by the name they PUBLISHED, two letters at
  least, at most eight answers, 30 lookups a minute per person
  (`channel-mentionable.ts`). Banned members, unpublished names and people
  blocked either way are never offered. It does show a member that somebody
  with a published name has joined that channel.
- **Reactions:** one, «Полезно»: a count and whether it is yours. Who pressed it
  is stored and exported to that person, shown to nobody, and notifies nobody.
- **Suggestions:** the directory compares the open farm's crops and region with
  the channel keys and marks the ones that fit. Computed on each read, not
  stored; nobody is joined to anything.
- **Attribution:** «Name, Farm» where the author has PUBLISHED a
  `PersonProfile`; otherwise the farm alone (`toPostView`,
  `src/app-layer/usecases/channels.ts`).
- **Gate:** runtime flag `social.channels` (**on in production since
  2026-11-13**, per `CLAUDE.md` P9.5 measurement).

### 2.3 Public farm profiles and person profiles (P6)

- **Farm profile:** `FarmBrand` (editable) projected into `PublicFarmProfile`
  (what `/f/{handle}` serves). Public fields are limited by OD3: name, handle,
  logo/cover, bio, oblast, crops, size band, verified seal. **Never public:**
  ЕГН, УРН, address, exact hectares, parcels.
- **Consent:** publishing records `consentedAt` + `consentTextVersion`
  (`src/lib/public-profile/consent.ts`). Default members-only; search-engine
  indexing is a separate opt-in (`indexable`, default false; OD15).
- **Person profile:** `PersonProfile.displayName` / `about`. Setting a display
  name PUBLISHES it (`PUT /api/social/profile`); the copy says so.
- **ЕИК:** a farm-identity claim stores a blind index, not the ЕИК in clear, and
  a reviewer types the ЕИК found in the registry (`verifyFarmClaim`). OD2 notes
  that a 9-digit БУЛСТАТ of a self-insured farmer is itself personal data.
- **УРН (OD76):** the other number a farm can be verified by. The claim stores a
  blind index as above; the number is written to `FarmProfile.urn` (encrypted)
  only on verification. The farmer sends a photo or scan of an official document
  BY EMAIL to the operator mailbox, asked to cover the ЕГН first; Agrent records
  the KIND of document (`documentSeen`) and keeps no copy. The emailed copy sits
  in that mailbox until staff delete it: no job does, and account or farm erasure
  does not reach it. The review page tells the reviewer to delete it after each
  decision, and the privacy notice (`collectFarmNumber`) and the email itself tell
  the farmer that this happens. An ЕГН typed into the field, or into a reviewer's
  reason, is refused and is not stored, hashed or logged.

### 2.4 AI photo hint (P10.8)

- **What:** a farmer uploads ONE crop photo; the server returns up to three
  possible causes. `POST /api/t/{slug}/photo-hint`.
- **Flow** (`src/app-layer/usecases/photo-hint.ts`): sniff type →
  `scanOrRefuse` (ClamAV) → `stripImageMetadata` + downscale **in memory** →
  Anthropic Messages API (`src/app-layer/ai/photo-hint-reader.ts`, model
  `claude-sonnet-4-6`) → dose filter → response with `Cache-Control: no-store`.
- **Nothing is stored:** no photo, no hint. One `AiUsageEvent` row survives,
  keyed by a random correlation id (not a hash of the photo).
- **Personal data in the photo:** incidental — a face, a hand, a number plate,
  a house in the background. Location metadata is stripped before sending.
- **Gate:** flag `ai.photo-hint` (default OFF), permission `knowledge.view`,
  `PHOTO_HINT_LIMIT` 10/hour per caller, and the farm's AI budget, which is
  smaller for a farm that is not verified (100,000 tokens a month, OD72).

### 2.5 Referrals and referral leads (P10.5)

- **Farm-owner invitation:** one `ReferralCode` per person, link `/r/{code}`.
  The page asks a prospective farmer for name, phone and explicit consent and
  writes a tenantless `ReferralLead` (`contactName`, `contactPhone`,
  `contactEmail?`, `consentAt`, `consentTextVersion`). It grants nothing.
- **Who reads leads:** the platform tenant's active OWNER/ADMINs at
  `/admin/referral-leads`. `referral-lead-alert` mails them a COUNT, never
  contact details.
- **Inviter sees:** an open count and the PUBLISHED display name of farms that
  registered through the code, never the registered name (which can be a sole
  trader's own name — OD2).
- **Attribution:** `ReferralAttribution` links the code to an invitee's first
  farm.
- **Mechanisator invitation:** the existing `TenantInvite` path (single-use,
  email-bound). No new processing.
- **Gate:** flag `social.referrals`, default OFF.

### 2.6 Trust & safety (P5)

- **Notices** (DSA Art 16): `ContentReport` — signed-in via
  `/api/social/reports`, anonymous via `/api/public/notices`. `detail` is
  encrypted (global KEK). A `ReportSnapshot` captures the reported content at
  filing time for the moderator: its text, and since 2026-12-28 a copy of the
  photo or voice note of a channel post or direct message (#3758). The copy
  outlives the author's deletion and account erasure, like the text, for the
  same six years. A direct message is copied only when the notifier is in that
  conversation. Each opening is recorded in the audit chain first. The copied
  file is not encrypted at rest and not in the backups, like the original.
- **Decisions:** `ModerationAction` (kind, rationale, `moderatorRef`).
  `moderatorRef` records a platform-key GENERATION or a session user id, never
  a caller-supplied name (`moderatorRefFor`, `src/lib/auth/platform-admin.ts`).
- **Statements of reasons** (Art 17): `StatementOfReasons`, composed in the
  recipient's language at send time and emailed by `statement-dispatch`.
- **Suspension and termination:** `User.suspendedAt`, enforced on every
  authenticated request through `getSessionOrThrow` and the session gates.
- **Notice scoring (shadow) — OFF by OD32**, behind the flag `moderation.notice-score` (default OFF), until a legitimate-interest assessment is signed off. When on, `notice-score` sends each notice's `detail`
  text, its reason code and an `anonymous` flag — never the reporter's id — to
  Anthropic, and stores a `NoticeScore` that **nothing reads**
  (`tests/guards/notice-score-is-shadow-only.test.ts`; RLS denies every
  request-path read).
- **Auto-hide:** three distinct VERIFIED reporters hide a channel post
  provisionally (`channel-auto-hide`). Dormant while no farm is verified.

## 3. Necessity and proportionality

| Feature | Purpose | Lawful basis (**lawyer to confirm**) | Why this data and no more |
|---|---|---|---|
| DMs | let farmers talk to each other | Art 6(1)(b) — the service the person signed up for | only participants, body, optional photo/link; no read of contacts or address book |
| Channels | official topic and regional discussion | Art 6(1)(b) | membership, posts, mentions. Body plaintext by design so P9.7 can search it (`DELIBERATELY_PLAINTEXT`) |
| Public profiles | let a farm be found | Art 6(1)(a) consent, recorded with version | OD3 allowlist; never exact hectares, parcels, address, ЕГН |
| Photo hint | cautious agronomic hint | Art 6(1)(b) on request | one photo, metadata stripped, not stored, no dose |
| Referral leads | let staff call a farmer who asked | Art 6(1)(a) consent captured on the page | name + phone (+ optional email); no farm data |
| Notices / moderation | DSA Arts 16, 17, 23 | Art 6(1)(c) legal obligation | report reason code, subject, optional free text; reporter id kept for audit (Art 17(3)(b) ruling of 2026-10-11) |
| Notice scoring | evaluate whether automated triage would be safe, before using it | Art 6(1)(f) legitimate interest — **needs an LIA** | detail text only, no reporter id; output read by nobody |

**Data minimisation controls in code:**

- Push payloads carry no free text — catalogue copy only
  (`push-payload-carries-no-free-text`).
- The triage queue returns `anonymous: boolean`, never `reporterUserId`.
- The anonymous notice response is exactly `{id, status}` — it discloses
  nothing about the subject (`tests/unit/trust-safety-routes.test.ts`).
- A social block reveals nothing to the blocked person
  (`tests/unit/person-block-is-silent.test.ts`).
- Sentry's `dataCollection` is pinned off for bodies, headers, cookies, query
  params and user info (`src/lib/observability/sentry-data-collection.ts`);
  no session replay.
- The SWR disk cache is an ALLOWLIST and excludes DMs, channels and leads
  (`src/lib/swr/persistent-cache.ts`, `tests/guards/swr-persist-allowlist.test.ts`).

## 4. Risks to data subjects

Scored **likelihood × severity**, each Low / Medium / High, BEFORE mitigation.

| # | Risk | L | S |
|---|---|---|---|
| R1 | Operator or an attacker with database + key access reads private DMs | M | H |
| R2 | A person sees another person's DM, channel-membership or block data (access-control defect) | M | H |
| R3 | Harassment, scams or unwanted contact through DMs or channels | H | M |
| R4 | A public profile discloses more than the farm meant to — e.g. a sole trader's own name or a 9-digit БУЛСТАТ | M | M |
| R5 | Photo sent to a US AI provider contains a face, plate or location; provider retains or trains on it | M | M |
| R6 | A referral lead is contacted without valid consent, or kept indefinitely | M | M |
| R7 | A false or malicious notice gets lawful content removed or an account suspended | M | H |
| R8 | A notice's free text (which may describe a third party) leaves the EU to an AI provider | M | M |
| R9 | A person believes they are erased when they are only pseudonymised | H | M |
| R10 | Minors (under 18, against OD33) use DMs and channels | M | H |
| R11 | A data subject cannot get a copy of their data, or the copy omits something | L | M |
| R12 | Data persists on a shared or lost phone | M | M |
| R13 | Backups retain erased data | H | L |

## 5. Mitigations, citing the controls

| Risk | Controls in place | Residual |
|---|---|---|
| **R1** | `DirectMessage.body` encrypted at rest under the global KEK (`src/lib/security/encrypted-fields.ts`, `GLOBAL_KEK_MODELS`); KEK required in production by three independent startup checks; the key sits in `/opt/agrent/.env`, not in the database. Moderation access is one person — the managing director / owner (OD35). | **HIGH, accepted by OD6.** Not end-to-end encrypted. The operator — and anyone holding the VM — can decrypt every DM. The key sits on the same disk as the ciphertext. The backups (a nightly `pg_dump` and the WAL archive) hold ciphertext without the key, and no disk snapshot exists (`docs/backup-restore.md`). **This must be said plainly in the privacy notice** (gap G-02). |
| **R2** | Postgres RLS on every DM and channel table; `conversation_participant_select` admits the caller's own row only; block predicates in `person-blocks.ts`; property test over 8,000 pairs (P8.9); integration tests run in the production caller's context (#1664 lesson); `getSessionOrThrow` suspension gate. | Low. P11.9 adds a manual cross-user sweep before launch. |
| **R3** | Request bucket (one message until accepted, OD13), `DM_OPEN_LIMIT` 5/hour, slow mode for unverified or <7-day-old accounts (`src/lib/security/slow-mode.ts`), person blocks, report control on every message and post, mention cap of five, channel bans that keep the membership row. | Medium. Moderation is one person — the managing director / owner (OD35); a flood, or that person's absence, puts the 24h target at risk. OD10's deputy is not appointed. |
| **R4** | OD3 allowlist enforced by the projection (`PublicFarmProfile` has no hectares/parcel/address columns); per-field hide toggles; publish needs explicit consent recorded with text version; `noindex` default (OD15); the referral page never shows the registered name. | Medium. A sole trader who types their own name as the farm's display name publishes it by choice. The consent copy should say so (**lawyer**). |
| **R5** | Metadata stripped and image downscaled before sending; not stored; `no-store`; one photo per call; 10/hour; a smaller monthly AI allowance for unverified farms; flag default OFF. | Medium. Transfer to the US (§6). Anthropic's DPA is accepted (OD38) under **standard commercial API terms, NOT zero data retention** — inputs and outputs are retained for the period in Anthropic's published policy and DPA, and its Commercial Terms say it "may not train models on Customer Content from Services". Transfer mechanism per that DPA, **lawyer to confirm**. Since #3728 the privacy notice has an AI section naming Anthropic, what is sent, the no-training term and the way out, and every AI route refuses until the person agrees once (`assertAiConsent`). The notice does not yet name the US transfer mechanism, which waits on the lawyer (G-03, #3743). |
| **R6** | Consent checkbox + `consentAt` + `consentTextVersion` stored; staff alert carries a count, never contact data; staff can delete a lead (`deleteReferralLead`); only platform OWNER/ADMIN can read leads (`admin.manage` + `assertPlatformSupport`). | Low. Since #3696 a lead is deleted 180 days after the request whether or not staff called (`referral-lead-retention`), and the privacy notice states the period from the same constant. #3653 is closed. |
| **R7** | Every decision is a human act with a written rationale and an Art 17 statement in the recipient's language; auto-hide needs three VERIFIED reporters and is provisional; `CONTENT_RESTORED` exists; suspension does not decrement `sessionVersion` but can be lifted; the notice score is read by nothing. | Medium. **No internal complaint-handling system (DSA Art 20)** — micro/small exemption applies if the size determination holds (see `dsa-size-determination.md`), but an appeal route is still good practice. |
| **R8** | **Scoring is OFF (OD32)** until an LIA is signed off. When on: reporter id is never sent; anonymous flag only; `isPlatformAiSpendAllowed('notice-score')` caps spend; output unused. | Medium. Notice text may describe a third party and goes to the US. **Lawyer:** is shadow scoring proportionate before launch, or should it stay off until there is a decision to use the score? |
| **R9** | The privacy notice already says erasure is incomplete and why (`privacy.deleteIncomplete`); the registry guards that the notice discloses every `RETAINED_MODELS` survival (`privacy-notice-matches-erasure`). | Medium. The notice does not say that **channel posts remain readable in plaintext**, attributed to nobody (gap G-04). |
| **R10** | Shipped (OD33): an 18+ Terms clause (awaiting legal review), a required declaration at every sign-up recorded as `User.ageConfirmedAt`, and a one-time confirmation for existing users behind `auth.age-confirmation` (#3675). | Medium: a self-declaration is not verification (no date of birth by design). |
| **R11** | `GET /api/account/export` built from the same registry as erasure; derived-complete guard over the DMMF; second-person-absent tests. | Low. |
| **R12** | `sweepClientStores()` once per launch (24h); persistence allowlist; installed-PWA storage persistence. | Low–Medium. |
| **R13** | Nightly `pg_dump` kept **30 days** by bucket lifecycle; WAL archive a **7–14 day** point-in-time window (30-day bucket soft-delete); no disk snapshot (owner ruling 2026-12-21; `docs/backup-restore.md`). | Low, accepted: an erased person's identifying content survives in database dumps for up to 30 days after the 30-day grace. The privacy notice does not say so (gap G-05). |

## 6. Transfers outside the EEA

| Recipient | Data in the social scope | Location | Mechanism |
|---|---|---|---|
| Anthropic (Messages API; also the assistant, since `AI_BACKEND=claude` in production) | photo-hint images; notice `detail` text; assistant prompts | United States | DPA accepted (OD38), standard terms, not zero retention; SCCs in Anthropic's DPA or DPF certification — **lawyer to confirm which** |
| Email provider — **Resend** (API key and `smtp.resend.com` both configured, measured 2026-12-21) | Art 17 statements, notification emails, alert counts | EU region for SENDING (owner, OD38). **Storage: TO CONFIRM**, reported to be in the USA (X3 in `records-of-processing.md`) | DPA accepted (OD38) |
| Apple (APNs, Sign in with Apple) | push token, catalogue-copy notification; sign-in identity | United States | **TO CONFIRM** |
| Browser push services (Google FCM, Mozilla, Apple) | push endpoint + catalogue-copy notification | United States / varies | **TO CONFIRM** |
| Sentry (server, and the browser since 2026-12-28) | error events, from the server with an opaque user id, no bodies; from the browser with the page address, and page timings for 2 % of visits | **EU (Germany)** — `*.ingest.de.sentry.io` | within EU; DPA accepted (OD38) |
| Google Cloud (GCE VM, backup buckets, monitoring) | everything at rest | VM in `europe-west1-b`; dump and WAL buckets in `eu` multi-region | within EU; DPA accepted (OD38); Art 48/US-access analysis — **lawyer** |

## 7. Residual risks stated plainly

1. **The operator can read every direct message.** Bodies are encrypted at rest
   under a key the operator holds; there is no end-to-end encryption (OD6). This
   is a deliberate trade so that a reported message can be moderated.
2. **Channel posts are not encrypted at all.** They are plaintext so they can be
   searched (P9.7). After erasure they stay readable, attributed to nobody.
3. **Erasure is pseudonymisation, not deletion.** The `User` row survives;
   identifying columns are cleared or replaced with a random pseudonym that is
   stored nowhere. Notices a person FILED stay linked to them, and the platform
   audit chain is never rewritten (Art 17(3)(b), owner ruling 2026-10-11).
4. **Backups keep erased data for up to 44 days**: the WAL archive covers 7–14
   days and its bucket keeps expired objects recoverable for 30 more; a nightly
   dump is kept 30 days plus a 7-day soft-delete (`docs/backup-restore.md`).
   After a restore, later deletions are re-applied from the old cluster (OD64);
   after a total loss of the server, deletions from the last minutes (up to a
   day if the archive had also failed) may be unknown — accepted for launch
   (OD69), closed post-launch by #3762.
5. **One person moderates** — the managing director / owner (OD35). A notice flood, or that person's absence, can push handling beyond 24h.
6. **The age gate is a self-declaration.** OD33 sets 18+, and every new account declares it (#3675); nothing verifies it, by design (no date of birth).
7. **Photos and assistant prompts go to a US AI provider (Anthropic).** Its
   DPA is accepted under standard commercial terms, NOT zero data retention
   (OD38; see R5 and §6). Notice text would go too, but notice scoring is off
   until a legitimate-interest assessment exists (OD32). What remains open is
   the transfer mechanism (SCCs or DPF), for the lawyer (G-03, #3743).
8. **Retention periods are decided and every sweep is built; two only count
   so far** (owner rulings 2026-12-22, OD65–OD70, #3676). Deleting: DSA
   records after six years, held cases until resolved (`dsa-record-retention`);
   sessions per OD67, outbox and AI usage per OD70 (`personal-data-retention`,
   a switch per kind, on since 2026-12-23). Built 2026-12-28 in the same job
   and counting only until the owner turns each on: direct conversations 24
   months after the last message, photos included
   (`privacy.retention-direct-messages`), and notice scores after 90 days
   (`privacy.retention-notice-scores`). Until then those rows are kept. Channel
   content is kept for the life of the channel (OD66). Referral
   leads are deleted after 180 days (#3696). Referral attributions remain
   undecided.

## 8. Conclusion (to be completed by the controller)

- [ ] Residual risk acceptable without prior consultation (Art 36)? ____
- [ ] Measures required before national launch: ____ (suggested: G-02, G-03,
      G-06 from `gaps.md`, and a decision on R8)
- [ ] Signed off by ____ on ____
- [ ] Lawyer opinion recorded (no DPO — OD31): ____

## 9. When to review this DPIA

- a new processor, or a change of AI provider or model family;
- group conversations (breaks the two-party assumption in R2/R3 — see
  `CLAUDE.md` P8.9);
- the notice score being READ by anything (it stops being shadow mode);
- auto-hide becoming reachable (first verified farms);
- end-to-end encryption, or any change to OD6;
- crossing any threshold in `dsa-size-determination.md`.
