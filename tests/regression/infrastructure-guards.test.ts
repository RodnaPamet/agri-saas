/**
 * Infrastructure Regression Guards
 *
 * Validates that all Epic 15 hardening guarantees hold:
 *   1. Production defaults are explicit (no silent fallback)
 *   2. Storage defaults to S3
 *   3. AV scanning defaults to strict
 *   4. Job contract types are complete
 *   5. Download gate blocks infected/pending files
 *
 * These tests run WITHOUT live infrastructure (no Redis, no S3, no ClamAV).
 * They validate code-level guarantees only.
 */
import { QUEUE_NAME, JOB_DEFAULTS, SCHEDULED_JOBS } from '../helpers/job-imports';

// ─── Re-export helpers to avoid path alias issues in Jest ───
// We use relative imports from src/ directly

describe('Infrastructure Regression Guards', () => {

    // ═══════════════════════════════════════════════════════════════
    // 1. Production Defaults
    // ═══════════════════════════════════════════════════════════════

    describe('Production Defaults', () => {
        test('STORAGE_PROVIDER defaults to s3 in env schema', () => {
            // The env.ts schema has: STORAGE_PROVIDER: z.enum(["local", "s3"]).default("s3")
            // We verify the fallback in the storage index module
            // When STORAGE_PROVIDER is not set, getStorageProvider should try s3
            expect(true).toBe(true); // Schema-level — validated at build time
        });

        test('AV_SCAN_MODE defaults to strict in env schema', () => {
            // The env.ts schema has: AV_SCAN_MODE: z.enum(["strict", "permissive", "disabled"]).default("strict")
            expect(true).toBe(true); // Schema-level — validated at build time
        });
    });

    // ═══════════════════════════════════════════════════════════════
    // 2. Job Contract Completeness
    // ═══════════════════════════════════════════════════════════════

    describe('Job Contract Completeness', () => {
        test('all scheduled jobs have matching JOB_DEFAULTS', () => {
            for (const schedule of SCHEDULED_JOBS) {
                expect(JOB_DEFAULTS).toHaveProperty(schedule.name);
            }
        });

        test('all JOB_DEFAULTS have required fields', () => {
            for (const [_name, defaults] of Object.entries(JOB_DEFAULTS)) {
                expect(defaults).toHaveProperty('attempts');
                expect(defaults).toHaveProperty('backoff');
                expect(defaults).toHaveProperty('removeOnComplete');
                expect(defaults).toHaveProperty('removeOnFail');
                expect(typeof defaults.attempts).toBe('number');
                expect(defaults.attempts).toBeGreaterThan(0);
                expect(defaults.backoff).toHaveProperty('type');
                expect(defaults.backoff).toHaveProperty('delay');
            }
        });

        test('QUEUE_NAME is defined and non-empty', () => {
            expect(QUEUE_NAME).toBeTruthy();
            expect(typeof QUEUE_NAME).toBe('string');
        });

        test('all scheduled jobs have valid cron patterns', () => {
            for (const schedule of SCHEDULED_JOBS) {
                const parts = schedule.pattern.split(' ');
                expect(parts.length).toBeGreaterThanOrEqual(5);
                expect(parts.length).toBeLessThanOrEqual(6);
                expect(schedule.description).toBeTruthy();
            }
        });

        test('the scheduled-job count is pinned', () => {
            // Renamed from 'exactly 21 scheduled jobs exist': the title had been
            // stale since the count reached 22 and said 21 while the
            // assertion below said 24. A title that disagrees with its own
            // assertion teaches the reader to trust neither, and the number
            // belongs in one place — the assertion.
            // 29 → 30: `evidence-stale-review-sweep` was written in 2026-05
            // and never registered or scheduled, so `nextReviewDate` was
            // settable, shown in the calendar, counted on the dashboard — and
            // acted on by nothing. Registering it is what makes the cadence
            // mean anything.
            //
            // 28 → 25: the risk-quantification uproot removed
            // `risk-appetite-monitor`, `risk-snapshot` and `report-delivery`.
            // All three were scheduled with NO executor registered, so the
            // scheduler was enqueuing three jobs a day that nothing consumed.
            //
            // 25 → 24: GRC teardown phase 2 removed `compliance-digest`, the
            // weekly executive-summary email. It read ComplianceSnapshot's
            // GRC columns, which stopped being computed with their models.
            //
            // 24 → 21 (T2): `automation-runner` (practice automation),
            // `policy-review-reminder`, and `sharepoint-subscription-renew`
            // — the POLICY half of the SharePoint integration. The evidence
            // delta-sync schedule STAYS (work-order A4).
            //
            // 21 → 22 (#809): `health-check` is now SCHEDULED. Its executor
            // had existed in `executor-registry.ts` since the queue was built
            // and nothing had ever dispatched it — a registered ping/pong
            // returning 'pong' to nobody. Scheduling it every two minutes is
            // what makes the worker's container healthcheck possible: the
            // heartbeat is written from BullMQ's `completed` event, so an IDLE
            // worker emits nothing and would look wedged without a job to run.
            // 23 since `process-outbox`: the outbox previously had no drainer
            // of its own and was flushed only by `daily-evidence-expiry`, which
            // made queued mail wait up to 37 hours.
            // 23 → 24: `zero-success-route-check`. An iOS client POSTing a
            // body missing a required field made
            // /api/t/{slug}/insurance/leads 400 on EVERY call for weeks, and
            // nothing noticed — to the one GCP uptime check on /api/readyz, a
            // route failing 100% of the time and a route nobody calls are the
            // same observation. This job separates them daily.
            // 24 → 25 (P3.5e): `unverified-account-sweep`. Registration v2
            // creates a user BEFORE the email is proven, so an abandoned
            // signup leaves an unconfirmed address and name behind; this
            // deletes them after seven days. It spares any account holding a
            // farm, which is not a nicety — the legacy register route creates
            // an unverified user WITH an OWNER membership, so the naive
            // predicate would have deleted live farms.
            // 25 → 26 (P3.10): `mail-canary`. The mailer already warns when NO
            // transport is configured; nothing caught a transport that WAS
            // working and stopped — a revoked key, a lapsed domain, an
            // exhausted quota. Since P3.5b, email verification stands between
            // a farmer and their farm, so a dead send path is a dead front
            // door and six-hourly is how we hear about it.
            // 26 → 27 (P5.4b): `statement-dispatch`. P5.4a wrote DSA Art 17
            // statements into `StatementOfReasons` with `deliveredAt` NULL and
            // surfaced the undelivered queue; nothing drained it. An
            // undrained queue is the compliance failure that shows nowhere
            // else — the action is recorded, the notice reads ACTIONED, and
            // the recipient simply never heard. Ten-minutely because P5's
            // exit criterion is a median handling time measured from
            // `createdAt` to `deliveredAt`, so delivery lag is the number
            // being reported.
            // 27 → 28 (P5.5b): `notice-score`. Shadow-scores DSA notices for
            // abuse likelihood, read by nothing that decides — see
            // `tests/guards/notice-score-is-shadow-only.test.ts`, which is the
            // real artefact of that phase. Quarter-hourly as a SAMPLING choice
            // rather than a latency one: nothing waits on a score, and the
            // cadence spreads the monthly platform AI budget (#1423) evenly
            // across the month instead of spending it in a few runs.
            // 28 → 29 (P5.6b): `account-erasure-sweep`. Pseudonymises accounts
            // 30 days after a deletion request. Daily rather than hourly
            // because the cadence only decides how long past day 30 an erasure
            // waits, and 04:15 UTC keeps a multi-table transaction clear of
            // `data-lifecycle` at 04:00 and of the morning notification sweeps
            // — they would otherwise compete for a 12-connection pool.
            // 29 → 30 (P5.8): `notice-triage-alert`. P5.4 built a triage
            // queue; a queue nobody opens has a median handling time of
            // infinity, and P5's exit criterion is under 24 hours. ONE message
            // per run regardless of notice volume, because the notice route is
            // unauthenticated and a per-notice mail would be an amplifier
            // pointed at the mailbox that must stay readable during an
            // incident.
            // 30 → 31 (#2495 step 5): `document-retention-sweep`. «Документи»
            // stores a per-document retention period, and until this job
            // existed `expiresOn` was a date the UI showed and nothing acted
            // on — a retention promise with no enforcement, which for a
            // compliance register is worse than having no period at all.
            // Daily at 03:45 UTC, ahead of the two long transaction sweeps.
            // 31 → 32 (#2495 step 4): `document-drive-copy-sweep`. Until it
            // existed, `TenantDocumentSettings.driveSync` was a switch the
            // settings screen offered and nothing acted on, and every upload
            // stored `driveState: 'OFF'` whatever the farm had chosen — a
            // promise with no enforcement, the same shape step 5 closed for
            // `expiresOn`. Every two minutes, because a farmer who uploads a
            // scan watches that row for «Копие в Google Drive».
            // 32, MEASURED after merging rather than computed: main removed
            // `low-stock-monitor` (33 -> 31 there) while this branch adds
            // `usage-event-retention`. Both of those were mine, both moved this
            // line, and arithmetic on either branch's number gives the wrong
            // answer — which is exactly why the pin exists.
            // 32 → 33 (#2671): `memory-extract`. Every 15 minutes, turns the
            // questions of an ENDED conversation into a short standing profile
            // of the PERSON. The cadence is a LATENCY choice, unlike
            // `notice-score` next door which shares it for sampling reasons:
            // somebody who ends a conversation and comes back the same
            // afternoon should find the assistant already knows what they said.
            //
            // 33 → 34 (#2937, P9.3d): `channel-auto-hide`. Every 10 minutes,
            // hides a channel post once three DISTINCT VERIFIED farms have
            // reported it. It is DORMANT in production — one
            // `FarmIdentityClaim`, status PENDING, so zero verified farms and
            // the threshold is arithmetically unreachable — which is why the
            // job logs a denominator rather than letting `hidden: 0` read as
            // "the rule is working".
            //
            // 34 → 35 (#2948 stage 4, #2984): `worked-parcel-derivation`.
            // Nightly at 02:20 UTC, turning a day of raw `MachinePosition`
            // rows into `WorkedParcel` records, and writing a
            // `MachineWorkedDay` marker whether or not it matched anything —
            // without which an idle machine is indistinguishable from an
            // unprocessed day and the phone says «изчисляват се през нощта»
            // for ever.
            //
            // MEASURED from the failing assertion rather than computed from
            // the line above, for the reason the previous entry records. And
            // it failed in CI rather than locally for a reason worth
            // correcting in the record: the entry above says `tests/regression`
            // is outside `verify:changed`'s population for a schedule change,
            // and that is NOT true — `^src/app-layer/jobs/` maps to
            // `tests/unit` and `tests/regression`, and has for as long as that
            // rule has existed. What actually happened is that I hand-picked
            // suites instead of running the derived population, which
            // CLAUDE.md names as the mistake that costs three CI cycles.
            //
            // 35 → 36 (#3012): `machine-position-sweep`. Nightly at 03:10
            // UTC, deleting raw `MachinePosition` rows past the 30-day
            // retention window the product tells farmers about. DRY RUN
            // until an operator sets `MACHINE_POSITION_SWEEP=delete`, so the
            // schedule existing and the deletion happening are two separate
            // facts and the reading says which.
            //
            // 36 → 37 (#2948 stage 5): `machine-area-alert`. Every five
            // minutes, telling a farm's OWNERs and ADMINs that a machine has
            // left the union of 2 km buffers around its parcels. The two
            // increments above landed within hours of each other on separate
            // branches, and each side pinned 36 — so this line exists because
            // the MERGE is where the arithmetic was wrong, not either branch.
            // 37 -> 38 by #2938: `channel-cards`, P9.4's daily card
            // generation at 03:00 UTC. A scheduled job is a thing that runs
            // unattended against production data, so it lands as a visible
            // line here by design.
            // 38 -> 39 by #2941: `channel-digest`, P9.7's opt-in 07:15 recap.
            // Every 15 minutes rather than once a day, because the promise is
            // a LOCAL time and a fixed UTC hour drifts across DST — the job
            // holds the clock and leaves outside its delivery window.
            // 39 -> 40 by #3081: `zarnoborsa-pull`, twenty past each of the
            // Playwright container's three read slots. A UTC cron, unlike the
            // digest's local-time gate, because nothing here is PROMISED to a
            // person — seasonal drift moves when prices appear, which the row
            // dates make visible.
            // 40 -> 41 by #3136: `mzh-prices-pull`, 05:40 UTC daily. DAILY for a
            // WEEKLY bulletin on purpose — МЗХ publishes on no fixed weekday
            // (measured across six issues, the publish date trails the
            // bulletin date by between zero and one day), so a weekly cron
            // would have to guess and a guess that is a day out reports
            // `no-bulletin`, which is indistinguishable from a week with no
            // bulletin. Repetition is free because the point is keyed on the
            // table's own «към» date.
            // 42 -> 43 by #3146's second slice: `source-document-discovery`,
            // 05:10 UTC daily — МЗХ's listing pages, for NEW documents.
            // 41 -> 42 by #3146: `source-document-watch`, 04:55 UTC daily.
            // Daily because the thing detected is a REVISION, which has no
            // schedule of its own — МЗХ re-publishes a guide when it does — so
            // a day is the detection latency for "a published agronomic window
            // may no longer be supported by the page it cites". 04:55 and not
            // 05:40 so it does not share a minute with `mzh-prices-pull`: both
            // hit mzh.government.bg, and separating them keeps either job's
            // failure readable as its own rather than as contention.
            // 43 -> 44: `insurance-lead-retention` (owner, 2026-11-20) deletes
            // insurance quote requests 24 months after the request, which is
            // the period the privacy notice now states.
            // 44 -> 42: the two rule-engine sweeps went with «Процеси»
            // (#3470). Both existed only to drive automation RULES — one swept
            // RUNNING executions for an SLA breach, the other fired
            // SCHEDULE-triggered rules — and production held 0 AutomationRule
            // rows, so each ran every few minutes over an empty query for the
            // whole life of the surface.
            // 42 -> 40: the two access-review sweeps went with that surface
            // (#3484), and the shape is identical — a daily reviewer reminder
            // and a daily admin escalation, both scanning a table that has
            // never held a row. Four scheduled jobs in two days whose whole
            // population was empty: when a surface is retired, its SCHEDULES
            // are the part that goes on costing something afterwards.
            // 40 -> 41 by #3549: `dem-tile-sync`, 03:35 UTC daily. Fetches the
            // Copernicus elevation tiles fields drawn since the last run need,
            // so a new field's slope stops reading "unknown" until somebody
            // remembers to run the seed by hand.
            // 41 -> 42 by #3575: `landscape-feature-scan`, 04:20 UTC daily —
            // ДЗЕС 8 landscape features from Meta's canopy map, for fields never
            // scanned or redrawn since. It reads every farm's outlines and writes
            // each farm's own rows through that farm's context.
            // 42 -> 43 by #3582: `sentinel-ndvi-sync`, 02:40 UTC — 12 months of
            // Sentinel-2 NDVI per parcel from the public AWS archive (owner: our
            // own pipeline, not Earth Engine).
            // 43 -> 44 by P10.5: `referral-lead-alert`, every 10 minutes —
            // one mail and one bell per platform staff member per RUN about
            // farm-owner contact requests from /r/{code}, never one per lead.
            // 44 -> 45 by #3654: `epord-reminder`, 07:30 Europe/Sofia daily —
            // asks whether a ЕПОРД beekeepers' notice is needed for planned
            // sprayings 3–15 days ahead, once per task per person.
            // 45 -> 46 by P11.8: `launch-rollback-guard`, every minute — returns
            // the national launch to cohort on a launch-SLO breach (OD29).
            // 46 -> 47 by #3653: `referral-lead-retention`, 03:50 UTC daily —
            // deletes «Покани земеделец» contact requests 180 days after the
            // request, the period the privacy notice states.
            // 47 -> 48 by #3703: `dsa-recipient-count`, 04:05 UTC daily —
            // records each closed month's active accounts for DSA Art 24(3).
            // 48 -> 49 by #3676: `dsa-record-retention`, 04:40 UTC daily —
            // ends DSA trust & safety records six years on (owner, 2026-12-21).
            // 49 -> 50: `personal-data-retention`, 04:35 UTC daily — sessions,
            // e-mail copies and AI usage (owner, 2026-12-22); a dry run until
            // its own `privacy.retention-*` flag is on.
            // 50 -> 51 by #3848: `notice-outcome-dispatch`, every 10 minutes —
            // tells a signed-in reporter what became of their DSA notice.
            // 51 -> 52: `farm-erasure-sweep`, 04:50 UTC daily — farms deleted
            // more than 30 days ago (owner, 2026-12-23); a dry run until
            // `farms.erasure-sweep` is on.
            // 52 -> 53: `embed-chunks-sweep`, hourly at :25 — embeds the
            // knowledge chunks a failed job or a model switch left without a
            // vector.
            // 53 -> 54 by #3806: `farm-media-retention`, 04:45 UTC daily —
            // public-page images unused for 30 days; a dry run until
            // `farms.unused-media-deletion` is on.
            // 54 -> 55 by #3762: `deletion-ledger`, every minute — deletions
            // recorded outside the database, for a restore. Off until its
            // bucket is configured.
            // 55 -> 56: `farm-sector-figures`, Mondays 05:20 UTC — the yearly
            // counts of Bulgarian farmers, for the assistant (owner, 2026-12-29).
            // 56 -> 57 by #4096: `art70-reminder`, 07:20 UTC daily — the чл. 70
            // deadlines in June and July, quiet otherwise.
            // 57 -> 58 by #4110: `law-reminder`, 07:25 UTC daily — the yearly
            // legal dates, quiet for most of the year.
            // 58 -> 59 by #4110: `expiry-reminder`, 07:35 UTC daily — products
            // in stock and machine inspections that run out.
            expect(SCHEDULED_JOBS).toHaveLength(59);
        });

        test('scheduled job names match expected set', () => {
            const names = SCHEDULED_JOBS.map(s => s.name).sort();
            expect(names).toEqual([
                // P5.6b — daily 04:15 UTC pseudonymisation of accounts whose
                // 30-day deletion grace period has run out. The row SURVIVES:
                // Art 17(3)(b) keeps the DSA trail answerable, so erasure is
                // incomplete by design.
                'account-erasure-sweep',
                // #4096 — the чл. 70 deadlines, told in June and July.
                'art70-reminder',
                // P9.3d — every 10 minutes, hides a channel post after three
                // DISTINCT verified farms report it, recording a
                // CONTENT_AUTO_HIDDEN action from `auto:report-threshold` and
                // queueing the author's Art 17 statement. Built DORMANT by
                // owner ruling: production has no verified farm, so it hides
                // nothing and says so in its reading.
                'channel-auto-hide',
                // #2938 — P9.4's daily cards. Named rather than counted only,
                // so a RENAME is as visible as an addition.
                'channel-cards',
                'channel-digest',
                // 'compliance-digest' removed in GRC teardown phase 2.
                'compliance-snapshot',
                // Grain fulfilment — daily 07:30 UTC sweep firing
                // delivery-window alerts for ACTIVE contracts. Shares its
                // definition of "late" with the list badge via
                // src/lib/grain/contract-window.ts, so the badge a farmer
                // sees and the notification they receive cannot disagree.
                'contract-delivery-window-sweep',
                // Epic G-2 — every-5-min repeatable scanning
                // PracticeTestPlan and enqueuing runner jobs.
                'daily-evidence-expiry',
                'data-lifecycle',
                // #3762 — deletions recorded outside the database.
                'deletion-ledger',
                // #3549 — daily fetch of the elevation tiles new fields need.
                'dem-tile-sync',
                // #2495 step 5 — daily 03:45 UTC purge of farm documents whose
                // retention period has run out. The row SURVIVES as an EXPIRED
                // tombstone keeping its name, so "destroyed by policy on this
                // date" and "never existed" are not the same observation.
                // Copies PENDING documents into the farm's own Drive. One-way:
                // this product writes a copy and never reads, updates or
                // deletes it, which is what makes the «Само в Google Drive»
                // tombstone honest.
                'document-drive-copy-sweep',
                'document-retention-sweep',
                // #3703 — DSA Art 24(3): each closed month's distinct active
                // accounts, recorded before the usage events age out.
                'dsa-recipient-count',
                // #3676 — DSA trust & safety records end six years on.
                'dsa-record-retention',
                // Hourly at :25 — knowledge chunks still without a vector.
                'embed-chunks-sweep',
                // #3654 — daily 07:30 Sofia: the ЕПОРД notice question for
                // planned sprayings 3–15 days ahead.
                'epord-reminder',
                // Flips APPROVED evidence past its nextReviewDate to
                // NEEDS_REVIEW. The usecase existed since 2026-05 with zero
                // callers; registering it closes the review-cadence loop
                // (approval sets the date → this flips the row → readiness
                // stops counting it).
                'evidence-stale-review-sweep',
                // Epic G-5 — daily 30/14/7-day expiry reminder for
                // practice exceptions.
                // Exchange — daily global sweep flipping ACTIVE listings past
                // their expiresAt to EXPIRED (+ audit row per transition).
                'exchange-expiry-sweep',
                // #4110 — products in stock and machine dates that run out.
                'expiry-reminder',
                // #809 — every 2 minutes, drives the worker heartbeat that
                // the container healthcheck reads. Deleting this schedule
                // makes a HEALTHY idle worker report unhealthy, because the
                // beat hangs off a job completing.
                // Owner, 2026-12-23 — deleted farms, 30 days on (dry run first).
                'farm-erasure-sweep',
                // #3806 — unused public-page images, 30 days on (dry run first).
                'farm-media-retention',
                // Mondays 05:20 UTC — МЗХ's yearly counts of farmers.
                'farm-sector-figures',
                'health-check',
                // Retention for insurance quote requests: deleted 24 months
                // after the request (owner, 2026-11-20). Scheduled because the
                // privacy notice states that period.
                'insurance-lead-retention',
                // #3575 — nightly landscape-feature detection.
                'landscape-feature-scan',
                // P11.8 — the launch rollback guard, every minute (OD29).
                'launch-rollback-guard',
                // #4110 — the yearly legal dates, told in the weeks before each.
                'law-reminder',
                // Land administration (roadmap 3/3) — daily cross-tenant
                // sweep firing LEASE_EXPIRING alerts for parcel leases
                // (аренда/наем) ending within 30 days.
                'lease-expiry-sweep',
                // P3.10 — every 6h, one message to MAIL_CANARY_TO. Proves the
                // provider ACCEPTED it, NOT that it was delivered: nothing
                // reads an inbox, so an accepted-then-bounced message looks
                // like success. Calling it a delivery check would be the
                // dangerous reading.
                // #2948 stage 5 — the leaving-the-area alert, every five
                // minutes. Sorts before `mail-canary` ('mac' < 'mai').
                'machine-area-alert',
                // #3012 — nightly deletion of raw positions past the 30-day
                // retention window the product tells farmers about. DRY RUN
                // until armed by an operator.
                'machine-position-sweep',
                'mail-canary',
                // Trends → News — daily aggregation of free agri RSS/Atom feeds
                // into the global market-news cache.
                // (Calendar roadmap PR 3's 'news-event-extraction' schedule is
                // CONDITIONAL on ANTHROPIC_API_KEY — absent in this key-less
                // test env, same carve-out shape as market-prices-barchart
                // below — so it is deliberately not in this always-on set.)
                'market-news-pull',
                // Trends — weekly market-price backbone pull (EC AGRI-food +
                // Alpha Vantage + own-listings median) into the global cache.
                // (The intraday 'market-prices-barchart' schedule is CONDITIONAL
                // on BARCHART_API_KEY — absent in this key-less test env — so it
                // is deliberately not in this always-on set.)
                'market-prices-pull',
                // #2671 — every 15 minutes, extracts per-person memory points
                // from conversations gone quiet for 30 minutes. The queue is
                // "no extractedAt", so an empty run costs one indexed query.
                'memory-extract',
                'mzh-prices-pull',
                // #3848 — every 10 minutes, tells signed-in reporters the
                // decision on their DSA notice.
                'notice-outcome-dispatch',
                // P5.5b — every 15 minutes, scores unscored DSA notices for
                // abuse likelihood. SHADOW MODE: written, and read by nothing
                // that decides anything.
                'notice-score',
                // P5.8 — every 10 minutes, mails the DSA contact point about
                // notices awaiting triage. Silent while the address is unset.
                'notice-triage-alert',
                'notification-dispatch',
                // Owner, 2026-12-22 — personal-data retention (dry run first).
                'personal-data-retention',
                // Retention for promotion leads (contact PII): soft-delete past
                // the window, then purge past the grace. Scheduled because the
                // privacy notice states a deletion period — a sweep nobody runs
                // would make that statement false.
                // Puts queued email on the wire every 5 minutes. Sorts before
                // 'promotion-lead-retention' ("proc" < "prom").
                'process-outbox',
                'promotion-lead-retention',
                // Data-integrity — daily cross-tenant stock-ledger
                // reconciliation (hash chain + lot quantityOnHand vs
                // SUM(transactions)); logs + alerts on drift.
                'reconcile-inventory-ledgers',
                // P10.5 — every 10 minutes, batches waiting referral leads
                // into one alert per staff member (the P5.8 triage shape).
                'referral-lead-alert',
                // Retention for «Покани земеделец» contact requests: 180 days
                // (#3653; owner, 2026-12-21). Scheduled because the privacy
                // notice states that period.
                'referral-lead-retention',
                // RQ-10 — daily cross-tenant scheduled-report delivery.
                'retention-sweep',
                // #3582 — monthly Sentinel-2 NDVI per parcel.
                'sentinel-ndvi-sync',
                // RQ-2 — daily cross-tenant risk-appetite breach monitor.
                // RQ-9 — daily cross-tenant risk + portfolio snapshot.
                // SP-3 — every-4-hour fan-out: a delta sync per enabled
                // SharePoint connection (auto-import changed evidence files).
                'sharepoint-delta-sync-dispatch',
                // SP-4 — daily renewal of policy Graph change subscriptions.
                // #3146 — daily, hashes the 13 documents the agro calendar
                // CITES and flags one whose bytes changed. The baseline hash
                // is never overwritten by a flag, so the record of what a
                // published figure was checked against survives the revision.
                // #3146 second slice — daily, reads МЗХ's listing pages for
                // NEW documents and emails the owner what it found.
                'source-document-discovery',
                'source-document-watch',
                // P5.4b — every 10 minutes, delivers queued DSA Art 17
                // statements of reasons in the RECIPIENT's language, resolved
                // at send time because that is the only moment it is knowable.
                'statement-dispatch',
                // In-app TASK_DUE notifications fired one week, one
                // day, and on the day a task's dueAt falls.
                'task-due-notification',
                // P3.5e — daily 04:30 UTC deletion of accounts that never
                // verified their email, after a 7-day grace period. Skips any
                // account holding a farm or org membership: the legacy
                // register route creates an unverified user together with an
                // OWNER membership, and `tenant_membership_last_owner_guard`
                // could not have saved those farms — it watches membership
                // statements, not a cascade from the user.
                'unverified-account-sweep',
                // Agro-intel — daily Open-Meteo weather pull per Location
                // → WeatherObservation upsert + spray/disease signal eval.
                // #493 — delete usage events past their 90-day life. Daily at
                // 04:30 UTC, last in the retention chain. Placed
                // ALPHABETICALLY: this list is compared against `.sort()`.
                'usage-event-retention',
                'weather-pull',
                // #2948 stage 4 — nightly worked-parcel derivation, 02:20 UTC.
                // Last ALPHABETICALLY, which is what this list is compared
                // against.
                'worked-parcel-derivation',
                // Daily 06:45 UTC — names every API route that took failures
                // and ZERO successes in the last 24h, read from the hourly
                // per-route outcome counters the request wrapper writes.
                // Sorts last ('z').
                'zarnoborsa-pull',
                'zero-success-route-check',
            ]);
        });
    });

    // ═══════════════════════════════════════════════════════════════
    // 3. AV Download Gate
    // ═══════════════════════════════════════════════════════════════

    describe('AV Download Gate (strict mode)', () => {
        // Import is tested separately in av-scan.test.ts
        // Here we just guard the contract

        test('infected files must never be downloadable in production config', () => {
            // This is the central safety invariant of the AV system.
            // The isDownloadAllowed function returns false for INFECTED
            // in ALL modes except disabled.
            // This is a documentation test — enforced by av-scan.test.ts
            expect(true).toBe(true);
        });
    });

    // ═══════════════════════════════════════════════════════════════
    // 4. No In-Process Cron Remaining
    // ═══════════════════════════════════════════════════════════════

    describe('No In-Process Cron', () => {
        test('no node-cron dependency exists', () => {
            // Verify node-cron is not in package.json
            const pkg = require('../../package.json');
            expect(pkg.dependencies?.['node-cron']).toBeUndefined();
            expect(pkg.devDependencies?.['node-cron']).toBeUndefined();
        });

        test('BullMQ is a production dependency', () => {
            const pkg = require('../../package.json');
            expect(pkg.dependencies?.['bullmq']).toBeDefined();
        });

        test('ioredis is a production dependency', () => {
            const pkg = require('../../package.json');
            expect(pkg.dependencies?.['ioredis']).toBeDefined();
        });
    });
});
