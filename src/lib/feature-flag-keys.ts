/**
 * Every flag key this codebase gates on — #2009 option 1, the in-repo half.
 *
 * ## What this list is for
 *
 * A `FeatureFlag` row that does not exist is OFF by design, so a surface whose
 * key was never inserted is unreachable for everybody while looking perfectly
 * implemented. That is #2009's instance 3: `social.public-profile` gated 12
 * call sites, production held exactly one row, and every one of those surfaces
 * returned `notFound()` for months.
 *
 * Answering "does every key the code gates on have a row" needs BOTH sides,
 * and only one of them lives here. This is that one: the list a production
 * check compares against. It is a plain constant rather than a generated JSON
 * artifact because the comparison runs IN the image — `/api/readyz` is the
 * reporting surface — and a constant is already there.
 *
 * ## Why a list at all, when the keys are in the call sites
 *
 * Because a grep over the call sites gets the wrong answer, and #2291 is the
 * measurement. #2009 proposes:
 *
 *     grep -rhoP "(?:isFeatureEnabled|assertFeatureEnabled)\(\s*'\K[a-z0-9.-]+" src/
 *
 * which finds FOUR of the six keys below. Five call sites pass a CONSTANT
 * rather than a literal (`NOTIFICATIONS_SSE_FLAG`, `REALTIME_FLAG`,
 * `FARM_REGISTRATION_FLAG`, `GOOGLE_INTEGRATION_FLAG`) and are invisible to
 * it. Two keys exist only behind one — `integrations.google`, and
 * `notifications.sse`, which is the flag that REPLACED
 * `NEXT_PUBLIC_NOTIFICATIONS_SSE`, i.e. #2009's own instance 2. A check that
 * re-misses the class it was written for is worse than none, because it
 * reports coverage.
 *
 * So the list is explicit and `tests/guards/feature-flag-keys-are-complete.test.ts`
 * derives the real population from source — literals AND single-level
 * constants — and fails when the two disagree in either direction. A key
 * whose first argument it cannot resolve statically is a hard failure there
 * rather than a silent omission, which is the property that makes this list
 * worth comparing anything against.
 *
 * ## Adding a flag
 *
 * Add the key here in the same diff as the gate. The guard will tell you if
 * you forget; the production row is a separate, deliberate act — see
 * `docs/runbooks/` and the feature-flag console at
 * `/api/admin/feature-flags`.
 *
 * ## What this list does NOT say
 *
 * Nothing about whether a key SHOULD be enabled. A row present with
 * `enabled=false` is a legitimate state, and P2–P6 surfaces are dark-launch by
 * default, so a missing row can be the intended pre-launch state too. The
 * distinction this enables is "no row at all" versus "a row someone decided
 * about" — not on versus off.
 *
 * It also records nothing about which keys currently lack a row. A snapshot of
 * production state baked into the image would be stale the moment somebody
 * used the console, and reading the live table is the entire point; the
 * 2026-10-24 measurement lives on #2291.
 */

/**
 * Sorted, so a diff adding one is a one-line change rather than a reflow.
 *
 * Each key is gated by at least one call to `assertFeatureEnabled` /
 * `isFeatureEnabled` under `src/`. The guard holds that correspondence.
 */
export const REFERENCED_FLAG_KEYS = [
    /**
     * «Агрономически календар» (agrent-ios #633/#636). Gates
     * `GET /api/agro-calendar`.
     *
     * Dark by default, and `feature-flags-capability` reports it in
     * `missingRows` until an operator inserts the row — the correct reading,
     * as for its neighbours: a key gating a route with no row is what that
     * capability exists to surface.
     *
     * The data it serves is PUBLISHED Bulgarian agronomy with a citation per
     * window, so there is no population to narrow to and no cohorts are
     * expected when it goes on — the same reasoning as `lunar.enabled`.
     */
    'agro.calendar',
    // #2421 — «Ортофотокарта». Dark by default and expected to STAY dark in
    // production until МЗХ answers the owner's licence enquiry; on for the
    // owner's tenant and the testers' cohort meanwhile, which is a row with
    // `enabled` true AND cohorts set (they compose as AND).
    //
    // `feature-flags-capability` will report this key in `missingRows` until
    // that row is inserted, and that is the correct reading rather than noise:
    // the key gates three routes and there is no row. Inserting the row with
    // the cohorts is what distinguishes "deliberately limited" from
    // "nobody ever inserted it" — the `social.public-profile` failure that
    // capability exists to report.
    'agro.orthophoto',
    /**
     * The vector branch's runtime rollback (A5, owner decision 2026-12-22).
     * ON, `retrieve()` answers every question from the keyword branch alone,
     * as if no embedding backend were configured; OFF, or with no row, the
     * configured backend is used as before. So, unusually, the ROWLESS state
     * is the live one (vectors on), and turning the flag ON is the rollback,
     * effective within the flag cache's 30 seconds instead of an env edit and
     * a container recreate. Resolved with no user: insert it with NO cohorts.
     * Listed in `DELIBERATELY_ROWLESS_FLAG_KEYS` below for that reason.
     */
    'ai.keyword-only-retrieval',
    /**
     * «Предположение на ИИ» — the on-demand photo hint (P10.8, OD28). Gates
     * `GET`/`POST /api/t/{tenantSlug}/photo-hint` and the journal's entry
     * point. Dark by default; the owner flips it. No cohorts are implied —
     * OD14's beta cohort is the natural first row.
     */
    'ai.photo-hint',
    /**
     * «Заявление по чл. 70» from the «Аренда» register (#3636). Gates the page
     * `/t/{slug}/rent/art70`, its link on «Аренда» and both
     * `/arenda/art70` routes. OFF until the owner has seen a sample
     * (owner, 2026-12-28); resolved per person, so a cohort works.
     */
    'arenda.art70',
    // «Асистент» (#2578). Dark by default and expected to STAY dark until the
    // assistant can answer from the farm's own data: the owner was asked when
    // to switch it on and chose "after it reads farm data" (2026-10-31,
    // confirmed in session). #2599 ships the stream with no tool loop, so
    // there is nothing for it to read yet.
    //
    // So `feature-flags-capability` will report this key in `missingRows`
    // until an operator inserts the row, and — exactly as for
    // `agro.orthophoto` above — that is the correct reading rather than noise.
    // A key gating a route with no row is what the capability exists to
    // surface; the difference here is that the absence is the DECISION, and
    // this comment is what tells the next reader so rather than leaving them
    // to insert a row to quiet a report.
    //
    // No cohorts were specified, so when it goes on it goes on for the
    // deployment. Note cohorts compose as AND — an enabled flag with cohorts
    // set is on for that cohort ONLY — which is the thing to get right if a
    // narrower rollout is ever wanted.
    'assistant.enabled',
    // The small assistant of a machine operator, on the phone (agrent-ios#915):
    // their own tasks, the map, field risk and «Профил». Its own key because
    // the role is confined for a reason, and opening the assistant to it is
    // the owner's separate decision. Without the row they are refused as
    // before. `assistant.enabled` must be on as well.
    'assistant.mechanisators',
    // «Какво помни асистентът» (#2671). A SEPARATE key from
    // `assistant.enabled` on purpose: what this gates is a STORE of what the
    // product remembers about a person, and that has to be switchable without
    // taking the assistant down with it — the reverse would mean the only way
    // to stop remembering is to stop answering.
    //
    // Dark by default, and `feature-flags-capability` will report it in
    // `missingRows` until an operator inserts the row. Same reading as the two
    // keys above: a key gating routes with no row is the thing the capability
    // exists to report, not noise. The row goes in at merge time, DISABLED —
    // an absent row and a disabled row behave identically to every caller, and
    // the only difference is whether the probe can see that somebody decided.
    'assistant.memory',
    // Dictation: a person's voice sent to Google for its text (#3901). Its own
    // key, so it can be stopped without stopping the assistant.
    //
    // It must STAY OFF until the processor agreement and EU storage are
    // confirmed in writing: `docs/implementation-notes/2026-12-24-voice-transcription.md`.
    // Under it each farm and each person still say yes for themselves.
    'assistant.voice',
    // The assistant's panel on the website (#3903). Its own key, so the
    // website can be tried by a few people while the phone's keeps running.
    'assistant.web',
    /**
     * The once-only 18+ declaration for EXISTING accounts (OD33, owner ruling
     * 2026-12-21) — see `@/lib/legal/age`. NEW sign-ups declare regardless of
     * this flag; it decides only whether an account that predates the
     * declaration is held at `/confirm-age` at its next sign-in. Resolved per
     * user, so ON with no cohorts asks everybody and ON with a cohort asks
     * that cohort. The row goes in DISABLED.
     */
    'auth.age-confirmation',
    /**
     * The national launch's registration switch (P11.8, #1202). ON lets a new
     * account in without an access key and stamps `accessGrantedAt`
     * (`isAccessPending`). Written ONLY by `POST /api/admin/launch` and its
     * rollback, never by hand. No row before launch day is the intended
     * closed state; the first launch creates it.
     */
    'auth.open-registration',
    /**
     * Tenant SAML / OIDC SSO and SCIM provisioning, TURNED OFF and dormant
     * (owner ruling 2026-11-18) — see `@/lib/auth/tenant-sso-availability`.
     * Unlike a dark launch these are not waiting to go on: no row is the
     * intended state, so their appearance in `missingRows` reads as "off, as
     * decided", not as a launch somebody forgot. Turning either back on is a
     * row with `enabled = true` and NO cohorts, because neither surface's
     * requests carry a user.
     */
    'auth.scim',
    'auth.tenant-sso',
    /**
     * Erasing deleted farms for good, 30 days on (owner decision 2026-12-23).
     * Irreversible, so without the row the daily `farm-erasure-sweep` only logs
     * how many farms are due. Resolved with no user, so with NO cohorts.
     * Turning it OFF stops the next run, not one in progress. The owner turned
     * it on 2026-12-24.
     */
    'farms.erasure-sweep',
    /**
     * Deleting public-page images nothing has used for 30 days (#3806, owner
     * ruling 2026-12-26). Without the row, or OFF, `farm-media-retention` only
     * dates and counts them. Turned on after the owner has read a count, with
     * NO cohorts: a job carries no user.
     */
    'farms.unused-media-deletion',
    'integrations.google',
    /**
     * P11.8 — while ON, the launch rollback guard logs and mails a breach and
     * changes nothing. Absent or OFF means ENFORCE, the intended state; the
     * launch runbook has the operator create the row explicitly OFF so the
     * choice is recorded.
     */
    'launch.rollback-dry-run',
    /**
     * «Вдъхновение» — the book library (#2980). Gates both reads:
     * `GET /api/library/books` and `GET /api/library/books/{slug}`.
     *
     * Dark by default, and expected to STAY dark longer than its neighbours.
     * Two switches have to be on before anybody reads a book, and they are
     * independent on purpose: this flag opens the surface, and
     * `Book.publishedAt` opens one book. A seeded text is invisible until an
     * operator runs `dist/seed.mjs library --publish <slug>`, because the
     * owner's constraint is that publishing waits for their review — so
     * turning this flag on does NOT publish anything, and a flag flip cannot
     * be the thing that leaks a text.
     *
     * `feature-flags-capability` will report it in `missingRows` until the row
     * is inserted, which is the correct reading for the same reason as its
     * neighbours above: a key gating routes with no row is what that
     * capability exists to surface.
     */
    'library.enabled',
    /**
     * «Лунен календар» — the lunar sowing calendar (#3070). Gates
     * `GET /api/lunar`, and every later lunar surface.
     *
     * Dark by default, and `feature-flags-capability` will report it in
     * `missingRows` until an operator inserts the row — the correct reading
     * rather than noise, for the same reason as its neighbours above: a key
     * gating a route with no row is exactly what that capability exists to
     * surface, and inserting the row is what separates "somebody decided this
     * is off" from "nobody ever inserted it".
     *
     * No cohorts when it goes on: the answer is astronomy and is identical for
     * every farm in the country on a given date, so there is no population to
     * narrow to. Note cohorts compose as AND — an enabled flag with cohorts
     * set is on for that cohort ONLY.
     */
    'lunar.enabled',
    /**
     * P5.5b's shadow scorer of DSA notices — the `notice-score` job. OFF until
     * a lawyer signs off a legitimate-interest assessment (owner ruling OD32,
     * 2026-12-21), so no row is the decided state and it is listed in
     * `DELIBERATELY_ROWLESS_FLAG_KEYS` below. Resolved with no user: turning
     * it on is `enabled = true` with NO cohorts.
     */
    'moderation.notice-score',
    'notifications.sse',
    /**
     * The personal-data retention sweep (owner ruling 2026-12-22), one key per
     * kind. ABSENT or OFF is a DRY RUN for that kind: the job counts what it
     * would change and logs the count. ON makes it delete (or, for AI usage,
     * clear the person). Read with no user, so turning one on is
     * `enabled = true` with NO cohorts — and the owner does that only after
     * reading the production counts. Listed in
     * `DELIBERATELY_ROWLESS_FLAG_KEYS` until then.
     */
    'privacy.retention-ai-usage',
    'privacy.retention-assistant-tombstones',
    'privacy.retention-direct-messages',
    'privacy.retention-email-copies',
    'privacy.retention-notice-scores',
    'privacy.retention-sessions',
    /**
     * P11.5 (#1202) — the installed-PWA touches: the Android share target's
     * landing page, the app-icon badge and the «Какво ново» sheet. One key for
     * all three because they ship and roll back together. Gates
     * `/t/{slug}/share`, the `/share` farm picker and the client island the
     * tenant layout mounts. Dark by default; the owner flips it.
     *
     * The manifest's `share_target` is STATIC, so with this key off Agrent
     * still appears in the Android share sheet and the landing renders a polite
     * «Тази функция още не е налична» page —
     * the flag gates where a share LANDS, not whether the sheet lists the app.
     */
    'pwa.app-integration',
    // Direct messages (P8.2, #2796). Dark by default, and expected to stay
    // dark until P8.3/P8.4 ship a UI: the nine routes answer 404 while the
    // flag is off, which is the designed pre-launch state rather than a fault.
    //
    // A SEPARATE key from `social.person-blocks`, which gates the ability to
    // block. Collapsing them would mean the only way to stop DMs is to stop
    // people blocking each other, which is the control you least want to
    // remove when you are turning messaging off.
    //
    // `feature-flags-capability` will report it in `missingRows` until an
    // operator inserts the row — the correct reading, as for the three keys
    // above, because a key gating routes with no row is what that capability
    // exists to surface.
    /**
     * P9 (#1200) — channels. Gates the channel directory, the feed, joining
     * and posting (P9.3a), and every later channel surface.
     *
     * `feature-flags-capability` reports this in `missingRows` until the row
     * exists, and that reading is CORRECT rather than noise — it is what
     * separates "deliberately off" from "nobody ever inserted it". The row
     * goes in DISABLED when this ships: #2861 is the instance where a missing
     * row made a built surface DARK rather than off, because
     * `assertFeatureEnabled` answers 404 for a disabled flag and a 404 is
     * indistinguishable from a route that does not exist.
     */
    'social.channels',
    'social.direct-messages',
    'social.farm-media',
    'social.farm-registration',
    'social.person-blocks',
    'social.public-profile',
    /**
     * P10.5 (#1201) — referrals through Viber (OD28). Gates
     * `GET`/`POST /api/social/referrals`, the «Покани земеделец» page, and
     * whether a `/r/{code}` link is LIVE — resolved for the code's OWNER, so
     * turning it off kills every outstanding link within the cache's 30s.
     * Dark by default; the owner inserts the row. A referral grants nothing,
     * so the flag gates a funnel, not an entry.
     */
    'social.referrals',
    /**
     * «Преброй какво имаш» — `/api/t/{tenantSlug}/inventory/count` and its
     * button on «Склад». A farm that saves a count gets `Tenant.stockUseFrom`,
     * and from that day its diary deducts from the store.
     *
     * Dark by default; the owner's farm first, which is a row with `enabled`
     * AND cohorts. Turning it off hides the count and refuses a new one. It
     * does NOT stop the deduction on a farm that has counted: its books would
     * then hold some uses and miss others.
     */
    'stock.opening-count',
    /**
     * #493 — product-usage telemetry ingest. Default OFF, and the ONLY way to
     * turn telemetry off without shipping an image, which is why it is a
     * runtime flag rather than a build-time constant.
     *
     * Also read per-caller by `/api/auth/me`, so a client checks it and records
     * nothing while it is false rather than learning from a 403.
     */
    'usage.events',
] as const;

/**
 * Referenced keys whose ABSENCE from `FeatureFlag` is a DECISION, not a
 * forgotten launch (#2841).
 *
 * `Feature flag coverage` runs on a schedule and had failed on every run for
 * six days — 21 to 26 November — on exactly these two keys. The facts it
 * reported were correct: both are referenced under `src/` and neither has a
 * production row. What was wrong is that it called them a failure, and a
 * scheduled job with no PR page that is red every day is a job people learn
 * to scroll past. That is #1076's lesson in a different costume.
 *
 * Tenant SAML/OIDC SSO and SCIM are TURNED OFF and dormant (owner ruling
 * 2026-11-18). Unlike a dark launch they are not waiting to go on, so no row
 * is the intended state — which `REFERENCED_FLAG_KEYS` already said in prose
 * above, while nothing acted on it. Owner ruling 2026-11-27 chose to teach
 * the checker over inserting `enabled = false` rows, so this list is where
 * that decision lives.
 *
 * ## What this does NOT do
 *
 * It does not hide anything. `featureFlagsCapability` still reports these
 * keys, under `dormantRows`, so `/api/readyz` says "these two have no row and
 * somebody decided that" rather than going quiet. Only `state` changes: an
 * absence that was decided no longer reads as `incomplete`.
 *
 * It also keeps the check's teeth for every other key — a genuinely
 * forgotten launch still turns `state` to `incomplete` and still fails the
 * workflow. The list is short and should stay so; an entry here is a
 * claim that somebody ruled, with the date.
 *
 * ## When a flag here goes live
 *
 * Delete its entry in the same change that inserts the row. The capability
 * reports a key that is listed here AND has a row under
 * `staleDormantEntries`, because an entry that has outlived its decision
 * reads exactly like a covered case — the failure mode of every allowlist
 * that outlives the thing it allowed.
 */
export const DELIBERATELY_ROWLESS_FLAG_KEYS = [
    // A5 (owner decision 2026-12-22): the keyword-only rollback. No row means
    // vectors stay on, which is the decided state; the operator inserts the
    // row only to roll the vector branch back. The one key whose ON state is
    // the safe one, so FEATURE_FLAGS_FORCE_OFF selects it (`retrieve.ts`).
    'ai.keyword-only-retrieval',
    // #3636 (owner, 2026-12-28): no row until the owner has seen a sample of
    // «Заявление по чл. 70». Delete this entry with the change that turns it on.
    'arenda.art70',
    // P11.8 (owner ruling 2026-12-21): the national registration switch. No
    // row until launch is the decided state — the LAUNCH CONSOLE
    // (`POST /api/admin/launch`) writes it, through `upsertFeatureFlag`, and
    // a hand-inserted row would be a launch nobody recorded in the `launch`
    // chain. Once launch has run the row exists for good (a rollback writes it
    // back to its snapshot rather than deleting it), so this entry then shows
    // under `staleDormantEntries` and is deleted in a follow-up.
    'auth.open-registration',
    'auth.scim',
    'auth.tenant-sso',
    // #3806 (owner ruling 2026-12-26): counts only until the owner has read a
    // count. Delete this entry in the change that inserts the row.
    'farms.unused-media-deletion',
    // OD32 (owner ruling 2026-12-21): notice scoring stays off until the
    // legitimate-interest assessment exists. Delete this entry in the change
    // that inserts the row.
    'moderation.notice-score',
    // OD65 and OD67 (owner rulings 2026-12-22): both sweeps only count until
    // the owner has read a count. Delete each entry in the change that inserts
    // its row.
    'privacy.retention-direct-messages',
    'privacy.retention-notice-scores',
] as const;

/**
 * Keys the PHONE gates on and nothing under `src/` does — the server only
 * carries them to the client in `/api/auth/me`'s `featureFlags`. Listed so
 * their row is expected like any other (`missingRows`) and is not counted
 * as an `orphanRows` retired flag; the guard holds that no server code gates
 * on one, since a key that grew a server gate belongs in
 * `REFERENCED_FLAG_KEYS`.
 */
export const CLIENT_ONLY_FLAG_KEYS = [
    /**
     * The seed burst on the phone (agrent-ios; owner 2026-12-19): five quick
     * taps on a bottom-bar button bubble up and burst into one crop's seeds.
     * For everyone or no one, from «Функции»; the row goes in DISABLED.
     */
    'fun.seed-burst',
] as const;

export type ReferencedFlagKey = (typeof REFERENCED_FLAG_KEYS)[number];
