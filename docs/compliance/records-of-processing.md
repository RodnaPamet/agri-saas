# Records of processing activities (GDPR Art 30(1))

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.**
> Derived 2026-12-21 from the code at `main`. Anything that cannot be verified
> from the repository is **TO CONFIRM**; nothing has been guessed. The Art 30(5)
> exemption for organisations under 250 staff does not apply where processing
> is not occasional, which is the case here — **lawyer to confirm**.

## Controller

| | |
|---|---|
| Name | **«Агрент ООД»** (Agrent OOD) — owner ruling 2026-12-21 (OD35); registration in progress |
| ЕИК | [ЕИК — registration in progress] |
| Registered address | [Registered address — registration in progress] |
| ДДС number | [VAT no. — registration in progress] |
| Contact for data protection | the privacy contact role on `/privacy` (`PRIVACY_CONTACT_EMAIL`) |
| DSA single point of contact | the managing director / owner of Агрент ООД (OD35), via `/dsa-contact` (`DSA_CONTACT_EMAIL`) |
| Moderator | the same role, alone (OD35) |
| DPO | none appointed (OD31); data-protection requests go to the privacy contact above |
| Representative (Art 27) | not applicable — Агрент ООД is established in Bulgaria |

**What `/privacy` shows today is NOT this table.** The live page names the
controller from `PRIVACY_CONTROLLER_NAME` / `_ADDRESS` / `_PHONE`, which still
name the previous entity («Инфлект» ЕООД). They are deliberately unchanged
until Агрент ООД is registered; the switch, and the fields to fill, are in
[`after-registration.md`](after-registration.md). The national launch waits on
it (OD39).

## Where the categories come from

Every person-naming model is classified, guard-enforced, in
`src/lib/privacy/personal-data-registry.ts` (`PERSONAL_DATA_REGISTRY`). That
file is the authority; the "Registry models" column below restates it per
purpose. Tenant-scoped models are classified in `TENANT_SCOPED_PERSONAL_DATA`
in the same file; its farm records (`KEEP`, one reason per model) are covered
by purpose P2 as a class rather than listed table by table.

## Processors and other recipients the code actually uses

Only those with a code path in this repository are listed. **Whether each is
switched on in production is configuration in `/opt/agrent/.env`, which this
repository cannot see — every "configured?" cell is therefore TO CONFIRM
unless it cites a measurement.**

| # | Recipient | Role | Code path | Configured in production? | DPA in place? | Location / transfer |
|---|---|---|---|---|---|---|
| X1 | **Google Cloud** (Compute Engine VM `agrent`, persistent disk, Cloud Storage backup buckets) | processor (hosting) | `deploy/docker-compose.vm.yml`, `docs/runbooks/production-vm.md` | yes — documented in `CLAUDE.md` | **yes — accepted** (owner, OD38); also covers Cloud Monitoring uptime checks (`infra/alerts/`) | `europe-west1-b` (Belgium); backup buckets `EU` |
| X2 | **Anthropic** (Messages API) | processor | `src/app-layer/ai/photo-hint-reader.ts`, `notice-scorer.ts`, `invoice-reader.ts`, `memory-extractor.ts` and `warning-explainer.ts` (via `routing.ts`), `field-briefing.ts`, `promotion-leaflet-reader.ts`, `support-scheme-extractor.ts`, news/МЗХ readers | **yes** — `ANTHROPIC_API_KEY` present and `AI_BACKEND=claude`, so the assistant runs on Anthropic as well as the direct readers (measured by env-var name, 2026-12-21) | **yes — accepted** (owner, OD38). **Standard commercial API terms, NOT zero data retention**: inputs and outputs are kept for the period Anthropic publishes in its privacy centre and Data Processing Addendum (`anthropic.com/legal/data-processing-addendum`); no number is restated here — read it from the policy at review time. Its Commercial Terms say Anthropic "may not train models on Customer Content from Services" (`anthropic.com/legal/commercial-terms`) | USA — transfer mechanism per the DPA, **lawyer to confirm** |
| X3 | **Resend** (email API) | processor | `src/lib/mailer.ts` (`https://api.resend.com/emails`), delivery webhooks | **yes** — `RESEND_API_KEY` present (measured by env-var name, 2026-12-21) | **yes — accepted** (owner, OD38) | EU region for SENDING (owner, OD38). **Storage: TO CONFIRM** — Resend's own page is reported to say that the region controls where email is sent from and that stored data is in the USA (seen as a search extract on 2026-12-28, not read) |
| X4 | **SMTP relay** (fallback mailer, `nodemailer`) | processor | `src/lib/mailer.ts` | **yes, and it is Resend too** — `SMTP_HOST=smtp.resend.com` (measured by env-var name, 2026-12-21); no second email vendor | see X3 | see X3 |
| X5 | **Sentry** (`@sentry/nextjs`) | processor | `src/lib/observability/sentry.ts` (server — sets an opaque user id), `sentry-client.ts` (browser — no replay), iOS app | **server: yes** — `SENTRY_DSN` present; **web client: yes** since 2026-12-28 — `NEXT_PUBLIC_SENTRY_DSN` is in the published build (measured in the served files). iOS is configured in the app, not here | **yes — accepted** (owner, OD38) | **EU (Germany)** — ingest host `*.ingest.de.sentry.io` (verified) |
| X6 | **Google** (OAuth sign-in; Drive integration) | independent controller for sign-in; processor-like for Drive copies — **lawyer to classify** | `src/auth.ts`; `farm-record-drive-export.ts` | **TO CONFIRM** | Google API terms — **TO CONFIRM** | USA |
| X7 | **Apple** (Sign in with Apple; APNs push; Apple Weather from the iOS app) | independent controller for sign-in; processor for push — **lawyer to classify** | `src/auth.ts`, `src/lib/notifications/apns.ts` | sign-in on web enabled (OD25); APNs **yes** — `APNS_*` present (measured by env-var name, 2026-12-21) | **TO CONFIRM** | USA |
| X8 | **Microsoft Entra ID** (OAuth sign-in) | independent controller | `src/auth.ts` (`azure-ad`) | **yes** — `MICROSOFT_CLIENT_ID`/`_SECRET`/`_TENANT_ID` present (measured by env-var name, 2026-12-21) | n/a / **TO CONFIRM** | **TO CONFIRM** |
| X9 | **Browser push services** (Web Push via VAPID — Google FCM, Mozilla, Apple) | processor-like transport | `src/lib/notifications/web-push.ts` | **TO CONFIRM** `VAPID_*` | none possible per vendor — **lawyer** | varies |
| X10 | **Stripe** | processor (billing) | `src/lib/stripe.ts` | **no** — no `STRIPE_*` var (measured by env-var name, 2026-12-21); self-hosted billing mode, no data sent. Not an active processor | n/a | n/a |
| X11 | **OpenRouter** or another OpenAI-compatible LLM endpoint | processor | `src/app-layer/ai/provider/openai-compatible-provider.ts` | **no** — `AI_BACKEND=claude` (measured by env-var name, 2026-12-21). Not an active processor. **Until 2026-12-22 it was a recipient nonetheless**: the assistant's route table failed over to openrouter.ai on an Anthropic failure and posted the prompt with a placeholder key before the 401. Since #3766 no route names one — every route fails over to another Claude model, and the local `ollama` target is refused unless `AI_BASE_URL` is this machine or network — and `tests/unit/ai-routing-contracted-provider.test.ts` holds the table to that | n/a | n/a |
| X12 | **MapTiler** (basemap tiles) | recipient of IP address via the browser | `src/lib/geo/basemap-style.ts` | **yes** — `NEXT_PUBLIC_MAPTILER_KEY` present (measured by env-var name, 2026-12-21) | **TO CONFIRM** | Switzerland — **TO CONFIRM** |
| X13 | **Have I Been Pwned** (password range API) | recipient of a 5-character SHA-1 prefix only (k-anonymity) | `checkPasswordAgainstHIBP` | yes by code; **TO CONFIRM** whether a prefix is personal data at all (**lawyer**) | n/a | **TO CONFIRM** |
| X14 | **Google Earth Engine** | processor (parcel geometry, not person data) | `GEE_*` | **yes** — `GEE_PROJECT_ID`, `GEE_SERVICE_ACCOUNT_KEY` present (measured by env-var name, 2026-12-21) | **TO CONFIRM** | USA |
| X15 | **agrozastrahovane.bg** (insurance partner) | independent recipient | insurance lead hand-over | disclosed in the privacy notice (`useInsurance`) | **TO CONFIRM** data-sharing agreement | Bulgaria |
| X16 | **Suppliers** receiving a consented offer request | independent recipient | `PromotionLead` | disclosed (`useSuppliers`) | per-consent | EU |
| X17 | **ClamAV, Redis, PgBouncer, Ollama** | run on the same VM, no third party | `deploy/docker-compose.vm.yml` | yes (ClamAV, Redis, PgBouncer) | n/a | VM |

| X18 | **Cloudflare Turnstile** (bot check on sign-up/sign-in) | processor — receives the visitor's IP and browser signals | `src/lib/security/turnstile.ts`, `src/components/auth/TurnstileWidget.tsx` | **TO CONFIRM** — active only when `TURNSTILE_SECRET_KEY` / `TURNSTILE_SITEKEY` are set | **DPA status to confirm with owner** | USA / global |
| X19 | **OpenStreetMap Nominatim** (street search) | recipient of the search text, sent from the VM (no account data) | `src/lib/geocoding/nominatim.ts` | yes by code (no key needed) | none (public service under a usage policy) — **owner to confirm** | **TO CONFIRM** |
| X20 | **Microsoft Graph** (Entra group sync; SharePoint integration on a farm's opt-in) | processor-like | `src/lib/auth/entra-graph.ts` | **TO CONFIRM** | **DPA status to confirm with owner** | **TO CONFIRM** |
| X21 | **Meteobot** (weather-station dashboard embedded on `/climate`) | recipient of the viewer's IP via the browser, on a farm's opt-in | `src/lib/security/meteobot.ts` | per farm | **DPA status to confirm with owner** | **TO CONFIRM** |
| X23 | **Open-Meteo** (weather) | recipient of a place: a field's, or a phone's rounded to about 5 km, and the phone's IP address when the iPhone app asks directly; no account data | `src/lib/weather/open-meteo-client.ts`; the iPhone app | yes by code (no key needed; the free service) | none found — **owner to confirm**; the free service is for non-commercial use | **TO CONFIRM** |
| X22 | **Google Cloud Speech-to-Text and Text-to-Speech** (Chirp 3: dictation, and the AI voice that reads answers aloud) | processor | `src/lib/speech/google-speech.ts`, `google-voice.ts` | **yes** — dictation is on for every farm unless its owner or administrator turns it off; the AI voice is off for a farm until one of them turns it on (owner, 2026-12-26) | **yes — confirmed by the owner, 2026-12-26** (Google's data processing terms for the project). The written copy is the owner's to keep; **lawyer to confirm** | EU endpoints pinned in code (`eu-speech.googleapis.com`, location `eu`; `eu-texttospeech.googleapis.com`); EU storage **TO CONFIRM** in writing |

OD38 covers X1, X2, X3/X4 and X5 only. For X6–X9, X12–X14 and X18–X23 the
**DPA status is to confirm with the owner**.

Not used, verified: Upstash (production pins `RATE_LIMIT_MODE: redis` on the
VM), S3 (production pins `STORAGE_PROVIDER: local`).

## Records, one per purpose

Retention: "**no automated deletion**" means no job in `src/app-layer/jobs/`
deletes the rows; they live until account erasure (if a registry entry erases
them) or for ever.

### P1 — Accounts, sign-in and sessions

| | |
|---|---|
| Subjects | users |
| Categories | name, email (+ blind-index hash), password hash, UI language, OAuth linkage, passkeys, sessions (`UserSession`, including IP address and user agent), suspension and deletion timestamps |
| Registry models | `Account`, `AuthSession`, `PasskeyCredential`, `PasskeyChallenge`, `SignInLinkAttempt`, `AppleLinkRevocation`, `PasswordResetToken`, `OrgMembership`, `UserSession`, `NativeRefreshToken`, `NativeAuthCode`, `UserMfaEnrollment`, `UserIdentityLink` |
| Basis | Art 6(1)(b) — **lawyer** |
| Recipients | X1, X3/X4 (verification and reset mail), X6/X7/X8 (sign-in) |
| Retention | while the account exists; unverified accounts swept after 7 days (`UNVERIFIED_GRACE_DAYS`); reset tokens expire after 1 hour; an Apple refresh token is kept (encrypted) only when Apple did not confirm that a deleted person's sign-in link is over, for at most five daily tries (#3881); erasure 30 days after request (`DELETION_GRACE_DAYS`). Sessions are valid while active: web 14 days (`SESSION_MAX_AGE_DAYS`), native 30 days idle, sliding (`SESSION_IDLE_MAX_AGE_DAYS`). Expired and revoked `UserSession` rows (IP, user agent) are deleted 90 days after they ended by `personal-data-retention` (OD67), except an unrevoked one while a phone still receives notifications through it (`privacy.retention-sessions`, on since 2026-12-23). At erasure every session is revoked and its IP and user agent cleared, but the row is kept: the session check reads a missing row as not revoked |
| Transfers | X6/X7/X8 — **TO CONFIRM** |

### P2 — Farm records (tenant data)

| | |
|---|---|
| Subjects | farm members; third parties named in records (lessors, workers) |
| Categories | journal, parcels, leases (`lessorName`/`lessorEik` encrypted), tasks, documents and photos, contracts |
| Basis | Art 6(1)(b) for the farm's own use; the farm's own legal duties (БАБХ ДНЕВНИК) — **lawyer** |
| Recipients | X1; X6 if the farm connects Google Drive. A Google or SharePoint connection holds the grant of the person who authorised it; at that person's erasure it is switched off and the credential deleted (the farm's admin reconnects with their own account). The grant itself at Google or Microsoft is revoked by the person in their own account; we no longer hold a token for it |
| Retention | while the farm exists. A deleted farm is kept 30 days (`FARM_RETENTION_DAYS`), then erased by the daily job `farm-erasure-sweep`, audit trail included; on since 2026-12-24 (`farms.erasure-sweep`). Kept after it (`farm-erasure-registry.ts`): the plant-protection diary of the last 3 years before the deletion, as one encrypted document, for 3 years from the farm's deletion (`FARM_DIARY_RETENTION_YEARS`, owner decision 2026-12-24), so that the farmer can show it at an inspection — **lawyer** to confirm the basis and the period; what is also another farm's, namely message and enquiry text it received and a listing it answered (the erased farm's name, contact and description cleared); what is a person's, namely their posts in channels, direct conversations, sessions and invitation credit (the farm's id cleared, so its name no longer shows; a session its own identity provider opened is revoked instead); entries in the organisation's and the platform's own audit chains; and moderation records for their own term. Backup copies last up to 44 days more. Evidence retention per `retentionUntil` (`jobs/retention.ts`); **no general deletion on account erasure** — authorship becomes unattributable. **The treatment diary keeps a member's certificates:** at erasure their certificate numbers and agronomist name are copied into the diary entries of treatments they carried out (of any status, so a reopened line keeps them), then cleared from the membership; the farm must keep that register. A done treatment line with no diary entry at all (a farm with the journal off) keeps the copy on the line itself. The person's name typed as ANOTHER member's agronomist stays: it is free text on that member's row, with no id to match |
| Transfers | X6 only on opt-in |

### P3 — Direct messages

| | |
|---|---|
| Subjects | sender, recipient |
| Categories | message body (encrypted, global KEK), photo, link card, reactions, read cursor, request state |
| Registry models | `Conversation`, `ConversationParticipant`, `DirectMessage`, `MessageReaction` |
| Basis | Art 6(1)(b) |
| Recipients | X1; X7/X9 (push with catalogue copy only, no message text); moderators when a message is reported (`ReportSnapshot`) |
| Retention | 24 calendar months after a conversation's last message, or after it was opened when nobody wrote (`DIRECT_CONVERSATION_RETENTION_MONTHS`, OD65): the conversation, its messages, reactions, read cursors and stored photos are deleted by `personal-data-retention`. A conversation with a message under a report not yet decided is kept until the decision; the report's own copy follows the moderation period (P9). **Counting only until the owner turns on `privacy.retention-direct-messages`** (built 2026-12-28), so until then nothing is deleted by age. On erasure: authorship pseudonymised, body kept for the counterparty until the conversation's own period ends, photos and reactions deleted |
| Transfers | push only — no content |

### P4 — Channels

| | |
|---|---|
| Subjects | members, authors, mentioned persons |
| Categories | membership, mute/read state, post body (**plaintext**), attachments (photo/voice), reactions, mentions, author's recorded farm |
| Registry models | `ChannelMembership`, `ChannelPost`, `ChannelPostReaction`, `ChannelPostMention` |
| Basis | Art 6(1)(b) |
| Recipients | every authenticated user (public within the platform); X7/X9 for mention/reply push and the 07:15 digest (catalogue copy) |
| Retention | **no automated deletion.** On erasure: authorship and membership pseudonymised; posts stay readable |
| Transfers | push only |

### P5 — Public farm profile and person profile

| | |
|---|---|
| Subjects | farm owner/members; the person whose display name is published |
| Categories | farm display name, handle, tagline, about, oblast, crops, logo/photos, consent timestamp + text version, indexing opt-in; person display name and about |
| Registry models | `PersonProfile` (`FarmBrand` / `PublicFarmProfile` are tenant / projection data) |
| Basis | Art 6(1)(a) consent (farm); setting a name publishes it (person) — **lawyer** |
| Recipients | the public at `/f/{handle}`; search engines only if `indexable` |
| Retention | until unpublished or deleted; person profile deleted on erasure. A logo or photo no page uses any more, and the small copy made from it: 30 days from when it stopped being used (`FARM_MEDIA_UNUSED_DAYS`, owner ruling 2026-12-26), then deleted with its bytes by the daily job `farm-media-retention` (#3806). **Not deleting yet:** the job only counts until the owner turns on `farms.unused-media-deletion`. Kept while the page is in a report not yet decided or removed by a moderator |
| Transfers | public web |

### P6 — Referrals and referral leads

| | |
|---|---|
| Subjects | the inviter; the prospective farmer (not yet a user) |
| Categories | inviter's code and open count; lead's name, phone, optional email, consent time + version; attribution of invitee to farm |
| Registry models | `ReferralCode`, `ReferralAttribution` (`ReferralLead` is tenantless but names no user — see gap G-09) |
| Basis | Art 6(1)(a) consent captured on `/r/{code}` |
| Recipients | platform OWNER/ADMINs; X3/X4 for the count-only alert |
| Retention | leads deleted 180 days after the request (`referral-lead-retention`, #3696; #3653 closed), or earlier by staff (`deleteReferralLead`). Code and attributions deleted on the inviter's erasure |
| Transfers | none beyond X1 |

### P7 — AI photo hint

| | |
|---|---|
| Subjects | the farmer; anyone incidentally in the photo |
| Categories | one image (metadata stripped, downscaled), locale; `AiUsageEvent` (token counts, model, random correlation id, `userId`) |
| Basis | Art 6(1)(b) at the user's request — **lawyer**. Not sent until the person has agreed on the one-time AI screen (`User.aiConsentAt`, versioned; withdrawable on `/account/profile`) |
| Recipients | X2 |
| Retention | photo and hint: not stored. `AiUsageEvent`: the person (`userId`) is cleared 12 months after the event; the row and its token totals stay as the farm's budget record (OD70), and the person's id is removed at erasure (`privacy.retention-ai-usage`, on since 2026-12-23) |
| Transfers | USA via X2 — **TO CONFIRM** mechanism |

### P8 — AI assistant, memory and document readers

| | |
|---|---|
| Subjects | users; persons named in invoices or documents |
| Categories | the question and what the person hands a feature (photo without location data, any file attached to a question, invoice, delivery note; for a warning explanation the block's crops, recent weather and the forecast for today and tomorrow, the hours still suitable for spraying, and the warning with its reasons); excerpts of shared-catalogue articles. **With the second switch only:** farm records the assistant reads through its tools (diary, tasks, costs, blocks and stores, the products in «Склад» with quantities and prices, the names of the machines, documents, contracts and other records it opens or fills, grain stocks and «Калкулатор» figures, Exchange listings, field risks), earlier conversations, assistant memory facts (`AssistantMemoryFact`, exported and erased), the screen the person is on, the farm's own knowledge-base articles, and the field briefing made when «Табло» opens (block names, crops, areas, satellite readings, yields, task and diary counts, matching articles) |
| Basis | Art 6(1)(b) — **lawyer**. Two per-person switches, both off until turned on and both withdrawable (owner ruling 2026-12-22): «Функции с ИИ» (`User.aiConsentAt` + `aiConsentVersion`) gates every person-facing AI route; «Асистентът да вижда данните на стопанството» (`User.aiExtraDataConsentAt` + `aiExtraDataConsentVersion`, valid only with the first) gates every category marked above, and memory extraction, which re-reads both just before each conversation is sent. Both count only under the current `AI_CONSENT_VERSION`. Each time a person turns either switch on or off, `AiConsentEvent` records it (person, switch, on or off, text version, web or phone, time), in the transaction that changes the switch, so agreement can be shown for any date from 2026-12-28 (Art 7(1)). The voice agreement has no such history |
| Recipients | X2 (`AI_BACKEND=claude` in production). **The AI voice, where a farm has it on:** X22 receives the text of an answer the person hears, which can hold the farm's figures and names; neither the text nor the sound is stored or logged. **Dictation (#3901), for every farm unless turned off:** X22 receives the recording and, with the second switch, the names of the farm's blocks, parcels, products, crops and people. Needs the farm's switch and a separate per-person agreement (`User.voiceConsentAt` + `voiceConsentVersion`). Neither the recording nor the text is stored or logged; `AiUsageEvent.billedSeconds` keeps the seconds |
| Retention | memory facts until the person deletes one («Изтрий» deletes the row; a replaced version is deleted when the newer one is written) or the account is erased; conversations the person deleted are deleted, text included, at once. `AiUsageEvent`: the person (`userId`) is cleared 12 months after the event, and the row and its token totals stay (OD70); the person's id is removed at erasure (`privacy.retention-ai-usage`, on since 2026-12-23). Points and conversations hidden before 2026-12-22 are removed by `personal-data-retention` (`privacy.retention-assistant-tombstones`, on since 2026-12-23). `AiConsentEvent`: **no automated deletion**; kept through an account erasure, and exported — how long is for the **lawyer** |
| Transfers | USA via X2 — mechanism **TO CONFIRM** |

### P9 — Trust & safety: notices, moderation, statements, suspension

| | |
|---|---|
| Subjects | notifiers (named or anonymous); persons whose content is reported; moderators (by key generation or user id) |
| Categories | reason code, subject reference, free-text detail (encrypted), snapshot of reported content (its text, encrypted, and a copy of the photo or voice recording of a reported channel post or direct message, not encrypted; #3758), decision, rationale (encrypted), statement body (encrypted), delivery time, suspension timestamps |
| Registry models | `ContentReport` (RETAIN_AND_EXPORT), `StatementOfReasons` (RETAIN_AND_EXPORT), `PlatformAuditLog` (RETAIN_ONLY) |
| Basis | Art 6(1)(c) — DSA Arts 16, 17, 23 |
| Recipients | the moderator — the managing director / owner of Агрент ООД, alone (OD35); X3/X4 for statements and the count-only triage alert; competent authorities on order |
| Retention | **6 years** (OD34) for `ContentReport`, `ReportSnapshot`, `ModerationAction`, `StatementOfReasons`, including past erasure under Art 17(3)(b). Enforced by the daily job `dsa-record-retention` (#3676), which deletes a whole case (notice, snapshot, score, actions, statements) once every part is past six years. It KEEPS, and counts, a case whose notice is undecided, whose statement of reasons was never delivered, or whose decision is still in force: content still removed or auto-hidden, a person still banned from a channel (#3785), or an account still suspended. Permanent removals and terminations stay in force, so those records are kept for as long as that lasts. The copied photo or recording is deleted with its case; a case whose file cannot be deleted is kept and retried the next day |
| Transfers | none beyond email |

### P10 — Notice scoring (shadow) — OFF by OD32

Not running: gated on the runtime flag `moderation.notice-score`, default OFF, until the lawyer signs off a legitimate-interest assessment. The record below describes the processing if it is turned on.

| | |
|---|---|
| Subjects | persons described in a notice; the notifier (anonymous flag only) |
| Categories | notice detail text, reason code, anonymous flag; output score + rationale (`NoticeScore`) |
| Basis | Art 6(1)(f) — **an LIA is needed** |
| Recipients | X2; nobody reads the output |
| Retention | the score and its reason are deleted 90 days after they were written (`NOTICE_SCORE_RETENTION_DAYS`, OD67) by `personal-data-retention`, or earlier with their case. **Counting only until the owner turns on `privacy.retention-notice-scores`** (built 2026-12-28). A report older than 90 days is never scored, so a deleted score is not written again |
| Transfers | USA via X2 |

### P11 — Notifications (push and email)

| | |
|---|---|
| Subjects | users |
| Categories | push subscription endpoints and APNs tokens, delivery preferences, deferral rows for quiet hours, outbound email copies (`NotificationOutbox`) |
| Registry models | `PersonPushDeferral` (ERASE_ONLY) |
| Basis | Art 6(1)(b) |
| Recipients | X3/X4, X7, X9 |
| Retention | deferrals until the 06:00 summary; outbox copies deleted 90 days after sending or final failure, never while pending (OD70; `privacy.retention-email-copies`, on since 2026-12-23). At erasure: push subscriptions, in-app notifications and settings are deleted, and every outbox row to the person's address (exact match, platform-audience mail excluded). **Not reached by erasure:** copies of the person's words in OTHER people's notifications and mail — a seller's bell and e-mail quote a buyer's enquiry text, and bells written before 2026-12-22 to a buyer's admins quote the seller's contact (no longer written). The e-mail copies are outbox rows and go with them (90 days); the in-app notifications have no retention yet, proposed: deleted 12 months after creation **TO CONFIRM** |
| Transfers | X7/X9 |

### P12 — Usage telemetry

| | |
|---|---|
| Subjects | users |
| Categories | screen and action events linked to the account; no typed content, no position |
| Basis | Art 6(1)(f) — **lawyer** |
| Recipients | X1 only |
| Retention | 90 days (`USAGE_EVENT_RETENTION_DAYS`) |

### P13 — Error diagnostics and logs

| | |
|---|---|
| Subjects | users |
| Categories | Sentry events from the server (stack, opaque user id) and, since 2026-12-28, from the browser (stack, browser, page address, page timings for 2 % of visits); no bodies, headers, cookies, query strings, no replay; container logs (`json-file`, 10 MB × 3 per container) |
| Basis | Art 6(1)(f) |
| Recipients | X5 |
| Retention | Sentry: **TO CONFIRM** (project setting); container logs rotate by size |
| Transfers | **TO CONFIRM** |

### P14 — Audit trails

| | |
|---|---|
| Subjects | users and operators |
| Categories | tenant `AuditLog` (hash-chained), `OrgAuditLog`, `PlatformAuditLog` |
| Basis | Art 6(1)(c)/(f) — **lawyer** |
| Recipients | X1; SIEM stream only if configured (opaque actor id, no free text) |
| Retention | **no automated deletion**; never rewritten on erasure. New rows name a person, a contract and an uploaded file by id, and the audit screen shows the current name when it is read (`resolveAuditSubjects`), so a name that leaves its record leaves the screen too. Older rows stay as written: member, custom-role, invitation and farm-creation rows from before 2026-12-23 hold an e-mail address; contract, delivery, evidence and journal-photo rows from before 2026-12-28 hold the counterparty or the file name. The names of machines, blocks, parcels, lots, bins, products, seasons, crop plans, tasks, journal entries, API keys, custom roles and integrations are still recorded, and so is the reason typed for a stock adjustment: they are about a thing, though an operator can type a person's name into one, and a reminder task carries the title of the evidence it is about |

### P15 — Insurance and supplier leads

| | |
|---|---|
| Subjects | requesting farmer |
| Categories | parcel name/crop/area, risk reading, quote, message; supplier offer request with consent |
| Registry models | `InsuranceLead`, `PromotionLead` |
| Basis | Art 6(1)(a)/(b) — **lawyer** |
| Recipients | X15 / X16 |
| Retention | insurance 730 days; promotion 730 days + 90-day purge grace — both automated and disclosed |

### P16 — Machine positions

| | |
|---|---|
| Subjects | drivers of tracked machines |
| Categories | position, speed, engine state (machine-keyed) |
| Basis | farm's legitimate interest — **lawyer** |
| Retention | 30 days raw (`RAW_POSITION_RETENTION_DAYS`) |

### P17 — Backups

| | |
|---|---|
| Subjects | all |
| Categories | the database only: a nightly `pg_dump`, plus the continuous WAL archive (P11.3). Neither contains the encryption key file, and uploaded files are not backed up. No disk snapshot exists (owner ruling 2026-12-21). Beside them, since 2026-12-28 (#3762), the deletion ledger: the opaque id, kind and time of each account erased, deletion asked for or withdrawn, and message or post deleted by its author, so that a restore can delete them again |
| Recipients | X1 |
| Retention | dumps 30 days (`gs://agrent-db-backups-hazel` lifecycle); WAL archive 7–14 days plus 30-day soft-delete (`gs://agrent-wal-hazel`); deletion ledger 45 days, in the bucket and in `DeletionLedgerEntry` — `docs/backup-restore.md` |
| Transfers | `eu` multi-region. The monthly restore drill reads both backups INSIDE Google Cloud, as a Cloud Build in `europe-west1` (owner ruling 2026-12-22). Until that change it downloaded them onto a GitHub-hosted runner, whose location GitHub chooses: GitHub was a recipient of backup data that this record did not name. It receives only the drill's status and a result object of names, times and counts now — `docs/backup-restore.md`, "Where the drill runs" |

## Security measures (Art 30(1)(g)), by reference

- Field encryption at rest with per-tenant DEKs and a global KEK —
  `docs/epic-b-encryption.md`.
- Postgres row-level security, FORCEd — `docs/rls-tenant-isolation.md`.
- Rate limiting, brute-force protection, HIBP — `docs/epic-a-security.md`.
- Session rows, revocation, suspension — `docs/epic-c-security.md`, P5.9.
- AV scanning of every upload — `src/lib/upload/ingest.ts`.
- Backups and monthly restore drill — `docs/backup-restore.md`.
