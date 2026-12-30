/**
 * Job Schedules — BullMQ Repeatable Job Definitions
 *
 * Defines the cron patterns and repeatable options for every scheduled job.
 * These are registered once by `scripts/scheduler.ts` and then BullMQ
 * automatically enqueues jobs at the specified cadence.
 *
 * Schedule semantics (preserved from legacy cron docs/comments):
 *   - automation-runner:       every 15 min (practice check scheduling)
 *   - daily-evidence-expiry:   daily at 06:00 UTC (sweep + outbox)
 *   - data-lifecycle:          daily at 03:00 UTC (purge + retention)
 *   - policy-review-reminder:  daily at 08:00 UTC (overdue review audit)
 *   - task-due-notification:   daily at 08:00 local (NOTIFICATIONS_TZ) (in-app task deadline reminders)
 *   - epord-reminder:          daily at 07:30 Europe/Sofia (ЕПОРД notice question, #3654)
 *   - retention-sweep:         daily at 04:00 UTC (evidence archival)
 *   - evidence-stale-review-sweep: daily at 04:30 UTC (APPROVED → NEEDS_REVIEW)
 *   - notification-dispatch:   daily at 07:00 UTC (single-pass: monitors + digest dispatch)
 *
 * IMPORTANT: deadline-monitor, evidence-expiry-monitor, and vendor-renewal-check
 * are NOT scheduled independently. They run as part of notification-dispatch
 * to prevent duplicate database scans. They remain registered in the executor
 * registry for ad-hoc/CLI/API use.
 *
 * Times are UTC unless the entry sets a `tz`. BullMQ uses standard
 * cron syntax and evaluates the `pattern` in `tz` when supplied.
 *
 * @module app-layer/jobs/schedules
 */
import type { JobName } from './types';
import { env } from '@/env';

export interface ScheduleDefinition {
    /** Job name — must match a key in JobPayloadMap */
    name: JobName;
    /**
     * Whether this schedule should be REGISTERED and RUN in this environment.
     * Defaults to true; set false by a key gate (see `ALL_SCHEDULES`).
     *
     * This exists so the schedule still APPEARS in `ALL_SCHEDULES` when its
     * key is absent. Before #803 a key-gated entry vanished from the array
     * entirely, which made "the code no longer defines this job" and "this
     * process cannot see the key" produce an identical observable — and any
     * reconcile keyed on the array would delete live schedules on a rotated
     * key.
     */
    enabled?: boolean;
    /** Cron pattern — evaluated in `tz` if set, otherwise UTC */
    pattern: string;
    /**
     * IANA timezone the cron `pattern` is evaluated in (DST-aware).
     * Omit for UTC. Passed straight into the BullMQ repeat options.
     */
    tz?: string;
    /** Human-readable description */
    description: string;
    /** Default payload for the repeatable job */
    defaultPayload: Record<string, unknown>;
    /** BullMQ repeat options */
    options?: {
        /** Timezone (default: UTC) */
        tz?: string;
        /** Max runs (undefined = forever) */
        limit?: number;
    };
}

/**
 * All scheduled jobs in the system.
 * Used by `scripts/scheduler.ts` to register repeatable jobs.
 */
export const ALL_SCHEDULES: ScheduleDefinition[] = [
    {
        /**
         * The worker's heartbeat driver (#809), and the ONLY reason this
         * schedule is this frequent.
         *
         * `worker.ts` refreshes a Redis heartbeat key from BullMQ's
         * `completed` event, so the key proves the worker actually pulled a
         * job and ran it — not merely that its process exists. Events need
         * jobs, though, and a quiet queue produces none. This cron guarantees
         * one every two minutes so an IDLE worker still beats.
         *
         * The executor has existed in `executor-registry.ts` since the queue
         * was built and nothing had ever dispatched it — a registered
         * ping/pong returning 'pong' to nobody. Scheduling it costs one
         * trivial job every two minutes and turns it into the liveness signal
         * the container healthcheck reads.
         *
         * Because the beat depends on THIS repeatable being registered, a
         * scheduler that never ran also shows up as a stale key. That is
         * deliberate: `scheduler.mjs` runs before `worker.mjs` in the same
         * container command, so a scheduler failure is a worker failure.
         */
        name: 'health-check',
        pattern: '*/2 * * * *',   // every 2 minutes
        description: 'Drive the worker heartbeat — proves the worker is consuming, not merely running (#809)',
        defaultPayload: {},
    },
    {
        /**
         * P5.8 — tell a human that notices are waiting.
         *
         * Every 10 minutes, which is what makes P5's "median handling under
         * 24h" reachable: the queue is only useful if somebody is told it has
         * something in it. ONE message per run regardless of how many notices
         * arrived, because `POST /api/public/notices` is unauthenticated and a
         * per-notice mail would be an amplifier pointed at the one mailbox
         * that has to stay readable during an incident.
         *
         * Silent and harmless while `DSA_CONTACT_EMAIL` is unset — it logs at
         * WARN and does nothing, and starts working the moment an operator
         * sets the address, with no deploy.
         */
        name: 'notice-triage-alert',
        pattern: '*/10 * * * *',  // every 10 minutes
        description: 'Mail the DSA contact point about notices awaiting triage (#1599)',
        defaultPayload: {},
    },
    {
        /**
         * P10.5 §1b — tell platform staff that a would-be farm owner asked to
         * be contacted about an access key. Batched every 10 minutes, one
         * message per recipient per run, for `notice-triage-alert`'s reason:
         * the form behind it needs no credential.
         */
        name: 'referral-lead-alert',
        pattern: '*/10 * * * *',  // every 10 minutes
        description: 'Mail platform staff about referral leads awaiting contact (P10.5)',
        defaultPayload: {},
    },
    {
        /**
         * P11.8 (#1202, OD29) — return the national launch to cohort within five
         * minutes of a launch SLO crossing. Every minute, because OD29's budget is
         * five minutes and the guard trips on the second consecutive breached
         * reading. While no launch is open, a run is one indexed read of the
         * `launch` chain and nothing else.
         */
        name: 'launch-rollback-guard',
        pattern: '* * * * *',  // every minute
        description: 'Return the national launch to cohort when a launch SLO is breached (P11.8)',
        defaultPayload: {},
    },
    {
        /**
         * #2495 step 5 — purge the documents whose retention period has run out.
         *
         * Daily, which only decides how long past its expiry day a document
         * waits — up to 24 hours. `expiresOn` is a calendar DAY KEY rather than
         * an instant, so a daily beat is the SAME granularity as the deadline
         * it enforces rather than an approximation of it. A tighter cadence
         * would buy nothing: nothing expires between two points on one day.
         *
         * 03:45 UTC, deliberately BEFORE `data-lifecycle` (04:00) and
         * `account-erasure-sweep` (04:15). Each purge is a short transaction
         * plus one object-store delete, so the cost is the object store rather
         * than the 12-connection pool — but putting it ahead of the two long
         * transaction sweeps keeps it from queueing behind them, and a
         * retention deadline is the one thing in this table that a regulator
         * can ask about by date.
         */
        name: 'document-retention-sweep',
        pattern: '45 3 * * *',
        description: 'Purge expired farm documents, leaving an EXPIRED tombstone (#2495)',
        defaultPayload: {},
    },
    {
        /**
         * #2495 step 4 — drain the documents waiting for a Drive copy.
         *
         * Every two minutes, matching `health-check`, and the cadence is a UX
         * decision rather than a throughput one. A farmer who uploads a scan
         * watches the row for «Копие в Google Drive»; its sibling's daily beat
         * would read as broken. The query is `driveState = PENDING`, indexed
         * and empty almost always, which is what makes a tight beat cheap.
         *
         * Not an on-upload enqueue. `driveState` is the durable queue, so a
         * lost enqueue cannot leave a row claiming a copy is on its way with
         * nothing to drain it — and that row would ALSO never expire, because
         * the retention sweep defers PENDING.
         */
        name: 'document-drive-copy-sweep',
        pattern: '*/2 * * * *',
        description: 'Copy PENDING farm documents into the farm’s Google Drive (#2495)',
        defaultPayload: {},
    },
    {
        /**
         * P5.6b — erase the accounts whose 30-day grace period has run out.
         *
         * Daily, which only decides how long past day 30 an erasure waits — up
         * to 24 hours, within any reading of "after 30 days" and far cheaper
         * than a tighter beat on a queue that is empty almost always.
         *
         * 04:15 UTC: after `data-lifecycle` (04:00) and before the morning
         * notification sweeps, so a long erasure transaction is not competing
         * with them for the 12-connection pool.
         */
        /*
         * P9.4's cards (#2938), daily.
         *
         * 03:00 UTC, deliberately BEFORE the 03:45-04:30 retention chain: this
         * is a short read-and-insert rather than a long transaction, so
         * queueing it behind those sweeps would delay the one job whose output
         * a person is meant to SEE that morning.
         *
         * A UTC cron rather than a zone-resolved instant, which is the
         * opposite of the choice #3020 made for the 06:00 summary — and the
         * difference is what the time MEANS. There, 06:00 is a promise to the
         * recipient, so DST drift would break it. Here the hour is only "early
         * enough to be there before anybody looks", and an hour of seasonal
         * drift changes nothing a reader could notice. The DAY is resolved in
         * `Europe/Sofia` inside the job, which is the part that must not drift.
         */
        name: 'channel-cards',
        pattern: '0 3 * * *',
        description: 'Generate the day\'s channel cards (#2938)',
        defaultPayload: {},
    },
    {
        /*
         * EVERY 15 MINUTES, not once at 07:15 UTC, because the promise is a
         * LOCAL time. `Europe/Sofia` is UTC+2 or UTC+3 depending on the
         * season, so a fixed UTC hour drifts by one across DST — and #2941
         * names exactly that as the failure: "silently shipping a digest that
         * arrives at 06:15 half the year".
         *
         * So the schedule is dumb and the JOB holds the clock: it asks whether
         * local time is inside the 07:15 delivery window and leaves otherwise.
         * Four runs fall inside that window, so a worker down for one beat
         * still delivers. Same shape as `statement-dispatch`, where the queue
         * is a column rather than a schedule.
         */
        /*
         * TWENTY PAST each read slot (#3081). The Playwright container reads
         * at 08:00 / 13:00 / 18:00 Europe/Sofia, so this runs after each one
         * with room for a slow page — and the job refuses a handoff older
         * than its window rather than re-ingesting yesterday's and reporting
         * `clean` about a fetch that never happened.
         *
         * A UTC cron here, unlike the digest's local-time gate, because
         * nothing is PROMISED to a person: an hour of seasonal drift moves
         * when prices appear by an hour, which the row dates make visible,
         * whereas the digest's 07:15 is a commitment to a reader.
         */
        name: 'zarnoborsa-pull',
        pattern: '20 6,11,16 * * *',
        description: 'Ingest the ZarnoBorsa handoff file (#3081)',
        defaultPayload: {},
    },
    {
        /*
         * DAILY, for a WEEKLY bulletin, and the mismatch is deliberate.
         *
         * МЗХ publishes on no fixed weekday — measured across six issues, the
         * publish date trails the bulletin date by between zero and one day
         * and the weekday moves. A weekly cron would therefore have to guess,
         * and a guess that is wrong by a day finds nothing and reports
         * `no-bulletin`, which is indistinguishable from a week with no
         * bulletin at all.
         *
         * So the job asks daily and the UPSERT makes repetition free: the
         * point is keyed on the table's own «към» date, so six re-reads of one
         * bulletin store one figure six times over the same row rather than
         * six rows. The cost is one listing-page GET and one PDF a day.
         *
         * 05:40 UTC: before the working day in Sofia either way, and off the
         * hour so it does not queue behind every other job's :00.
         */
        name: 'mzh-prices-pull',
        pattern: '40 5 * * *',
        description: 'Ingest МЗХ «Оперативен анализ» purchase prices (#3136)',
        defaultPayload: {},
    },
    {
        /*
         * Daily at 04:55 UTC — #3146.
         *
         * Daily because agrent-ios#639 asks for a daily check and because the
         * thing being detected is a REVISION, which has no schedule of its
         * own: МЗХ re-publishes a guide when it re-publishes it. A day is
         * therefore the detection latency, which is the right order for a
         * signal whose consequence is "a published agronomic window may no
         * longer be supported by the page it cites".
         *
         * 04:55 and not 05:40 so it does not share a minute with
         * `mzh-prices-pull`: both hit `mzh.government.bg`, and the watch
         * fetches thirteen documents sequentially while its neighbour wants
         * a listing page and a PDF. Separating them keeps either job's
         * failure readable as its own rather than as contention for one
         * government CMS. Off the hour for the same reason its neighbour is.
         */
        name: 'source-document-watch',
        pattern: '55 4 * * *',
        description: 'Hash the agro calendar’s cited documents and flag a change (#3146)',
        defaultPayload: {},
    },
    {
        /*
         * agri-saas#3146, second slice: МЗХ's listing pages, daily, for NEW
         * documents (owner, 2026-11-16: "querying the МЗХ for new series content
         * every day"). 05:10, between the citation watch at 04:55 and the
         * bulletin pull at 05:40, so no two of the three share a minute on
         * МЗХ's CMS.
         */
        name: 'source-document-discovery',
        pattern: '10 5 * * *',
        description: 'Find new МЗХ publications on their listing pages and email the owner (#3146)',
        defaultPayload: {},
    },
    {
        // Mondays, after the day's discovery (05:10) has recorded what is new
        // and before the bulletin pull (05:40): all three read МЗХ's CMS.
        name: 'farm-sector-figures',
        pattern: '20 5 * * 1',
        description: 'Refresh the yearly counts of Bulgarian farmers from МЗХ (owner, 2026-12-29)',
        defaultPayload: {},
    },
    {
        name: 'channel-digest',
        pattern: '*/15 * * * *',
        description: 'Send the opt-in 07:15 channel digest (#2941)',
        defaultPayload: {},
    },
    {
        name: 'account-erasure-sweep',
        pattern: '15 4 * * *',
        description: 'Pseudonymise accounts 30 days after a deletion request (#1597)',
        defaultPayload: {},
    },
    {
        /**
         * #493 — delete usage events past their 90-day life.
         *
         * Daily, which only decides how long past day 90 a row waits — up to 24
         * hours, within any reading of "kept for 90 days".
         *
         * 04:30 UTC, LAST in the 03:45–04:30 retention chain and deliberately
         * after `account-erasure-sweep` (04:15). Every other sweep in that chain
         * enforces a deadline somebody can ask about by date — a document's
         * `expiresOn`, a person's 30-day erasure — while this one enforces a
         * figure in our own privacy notice with a day of slack either side. It
         * is also the only one whose statement is a BULK delete, so it goes
         * where it cannot queue the others behind it on the 12-connection pool.
         */
        name: 'usage-event-retention',
        pattern: '30 4 * * *',
        description: 'Delete usage events older than 90 days (#493)',
        defaultPayload: {},
    },
    {
        /**
         * Owner rulings 2026-12-22: sessions 90 days after they end, e-mail
         * copies 90 days after sent or failed, AI usage unlinked after 12
         * months, direct conversations 24 months after their last message,
         * notice scores after 90 days, plus the assistant tombstones from
         * before «Изтрий» became a real delete. Each kind is a DRY RUN until its own `privacy.retention-*` flag is on.
         * 04:35 UTC, inside the retention chain after `usage-event-retention`
         * (04:30) and before `dsa-record-retention` (04:40).
         */
        name: 'personal-data-retention',
        pattern: '35 4 * * *',
        description: 'Delete ended sessions, old e-mail copies, old direct conversations and notice scores, unlink old AI usage (dry run until switched on)',
        defaultPayload: {},
    },
    {
        /**
         * Owner decision 2026-12-23: a deleted farm is erased for good 30 days
         * on. A DRY RUN until `farms.erasure-sweep` is on. 04:50 UTC, last of
         * the retention chain: one farm can be millions of rows, so nothing
         * with a deadline waits behind it on the pool. The nightly dump
         * (01:15) already holds the farm if something goes wrong.
         */
        name: 'farm-erasure-sweep',
        pattern: '50 4 * * *',
        description: 'Erase farms deleted more than 30 days ago (dry run until switched on)',
        defaultPayload: {},
    },
    {
        /**
         * #3762 — deletions recorded outside the database, for a restore. Every
         * minute, because what has not been sent when the server is lost is what
         * a restore cannot delete again. Off until its bucket is configured; an
         * idle run is two short queries and no call to Google.
         */
        name: 'deletion-ledger',
        pattern: '* * * * *',
        description: 'Record deletions outside the database, so a restore can apply them again (#3762)',
        defaultPayload: {},
    },
    {
        /**
         * #3806 (owner ruling 2026-12-26): an image no farm page uses is
         * deleted 30 days on. A DRY RUN until `farms.unused-media-deletion` is
         * on. 04:45 UTC, before `farm-erasure-sweep` (04:50), which can be long.
         */
        name: 'farm-media-retention',
        pattern: '45 4 * * *',
        description: 'Delete public-page images unused for 30 days (dry run until switched on) (#3806)',
        defaultPayload: {},
    },
    {
        /**
         * #3676 (owner, 2026-12-21): DSA trust & safety records end six years
         * on. 04:40 UTC, after the rest of the 03:45-04:30 retention chain, so
         * it never queues them behind it on the pool. Weekly would do; daily
         * keeps each run small and makes a missed run cost a day.
         */
        name: 'dsa-record-retention',
        pattern: '40 4 * * *',
        description: 'Delete DSA notices, actions and statements of reasons older than six years (#3676)',
        defaultPayload: {},
    },
    {
        /**
         * DSA Art 24(3) (#3703). Daily rather than on the 1st, so a missed run
         * costs nothing: the next one records the same month. 04:05 UTC, before
         * `usage-event-retention` (04:30) — the job only counts months wholly
         * inside the retention window anyway, so the order is belt and braces.
         */
        name: 'dsa-recipient-count',
        pattern: '5 4 * * *',
        description: 'Record each closed month\'s distinct active accounts for DSA Art 24(3) (#3703)',
        defaultPayload: {},
    },
    {
        /**
         * P9.3d (#2937) — the cadence, and why it is not `notice-score`'s.
         *
         * Every ten minutes, matching `statement-dispatch` rather than the
         * quarter-hourly sampling next door. The difference is what the
         * interval is FOR: `notice-score` spends an AI budget and spreads it
         * across the month, so a sparser schedule with a bigger batch would be
         * worse sampling. This spends nothing and is a LATENCY choice — a post
         * three verified farms have reported is one somebody wants gone now,
         * and up to ten minutes of exposure is the cost of not polling.
         *
         * It is not an `afterCommit` hook on the notice write, for
         * `notice-triage-alert`'s reason: that would make the rate the
         * reporter's to choose, and `PUBLIC_NOTICE_LIMIT` is 10/min per IP.
         */
        name: 'channel-auto-hide',
        pattern: '*/10 * * * *',  // every 10 minutes
        description:
            'Hide a channel post after 3 reports from VERIFIED farms (#2937). DORMANT: '
            + 'production has zero verified farms, so the threshold is unreachable — the '
            + 'job logs a denominator saying so rather than letting hidden=0 read as '
            + '"the rule is working"',
        defaultPayload: {},
    },
    {
        /*
         * #2948 stage 4 — derive yesterday's worked parcels, once a night.
         *
         * 02:20 UTC is 04:20 Europe/Sofia in winter and 05:20 in summer, which
         * is after the last night shift and before the morning one: a machine
         * still working at 02:00 would otherwise have its day cut, and the
         * `date` default is YESTERDAY precisely so the day being derived is
         * closed.
         *
         * Nightly rather than hourly because nothing waits on it — the read
         * says «изчисляват се през нощта» until it has run, which is a state
         * the phone renders deliberately. An hourly run would re-derive a day
         * that cannot change and spend PostGIS scans on it.
         *
         * It is scheduled in UTC because cron here has no timezone, so the
         * Sofia hour moves twice a year by an hour. That is acceptable for a
         * nightly derivation and is NOT acceptable for the day boundary, which
         * is computed in Europe/Sofia inside the job.
         */
        name: 'worked-parcel-derivation',
        pattern: '20 2 * * *',  // 02:20 UTC, nightly
        description: "Derive yesterday's worked parcels from raw positions (#2948, #2984)",
        defaultPayload: {},
    },
    {
        /*
         * #2948 stage 5 — the leaving-the-area alert, every five minutes.
         *
         * A LATENCY choice, not a sampling one: a machine leaving the farm is
         * something somebody wants to know about now, and the alert loses its
         * point at an hour's delay. Five minutes against a tracker reporting
         * every 30 s means a departure is noticed within ten fixes.
         *
         * Not every 30 s to match the tracker: the verdict needs a PostGIS
         * union per farm, and the thing being detected — a machine crossing a
         * 2 km boundary — does not happen at that resolution.
         *
         * `FIX_FRESHNESS_MINUTES` (30) is what keeps this from re-judging a
         * machine switched off last week from its final fix.
         */
        name: 'machine-area-alert',
        pattern: '*/5 * * * *',  // every 5 minutes
        description: 'Alert OWNER and ADMIN when a machine leaves the farm area (#2948 stage 5)',
        defaultPayload: {},
    },
    {
        /*
         * #3012 — delete raw positions past the 30-day window.
         *
         * 03:10 UTC, fifty minutes AFTER the derivation, and the order is the
         * point: a day must be derived before its raw rows can go, or that
         * day's work becomes unknowable. Fifty minutes is not the guarantee —
         * the guarantee is the 30-day window, which leaves a 29-day margin —
         * but running the sweep first would make that margin the only thing
         * between a slow derivation and a permanent loss, for no reason.
         *
         * DRY RUN until `MACHINE_POSITION_SWEEP=delete` is set. Every dry run
         * logs at WARN with the backlog it would remove, because an
         * unconfigured destructive control looks exactly like a working one.
         */
        name: 'machine-position-sweep',
        pattern: '10 3 * * *',  // 03:10 UTC, nightly, after the derivation
        description: 'Delete raw machine positions past the 30-day window (#3012)',
        defaultPayload: {},
    },
    {
        /**
         * P5.5b — shadow-score the unscored notices.
         *
         * Quarter-hourly, which is a SAMPLING decision rather than a latency
         * one: nothing reads a score, so nothing is waiting for it. What the
         * cadence buys is an even spread of the monthly platform AI budget
         * across the month — a sparser schedule with a bigger batch would
         * spend it in a few runs and leave the rest of the month unscored,
         * which is the worst possible sampling for judging whether the scorer
         * works.
         *
         * The three docblocks in this stretch each documented the entry BELOW
         * the one they describe until this merge: inserting `channel-auto-hide`
         * ahead of `notice-score` took its comment, and every later insertion
         * shifted the error along. Realigned here because a cadence rationale
         * attached to the wrong schedule is read as that schedule's reasoning.
         */
        name: 'notice-score',
        pattern: '*/15 * * * *',  // every 15 minutes
        description: 'Shadow-score DSA notices for abuse likelihood; read by nothing (#1596)',
        defaultPayload: {},
    },
    {
        /**
         * #2671 — extract remembered points from conversations that have ENDED.
         *
         * Every 15 minutes, and the cadence is a LATENCY choice rather than a
         * sampling one, which is the opposite of `notice-score` next door.
         * Nothing waits on a score; a person who ends a conversation and comes
         * back the same afternoon should find the assistant already knows what
         * they said. The idle threshold (30 minutes) dominates anyway — a
         * sparser schedule would add its own interval on top of that wait for
         * no saving, because the queue is almost always empty.
         *
         * It cannot run away: `attempts: 1`, a batch cap of 20, and the queue
         * is "conversations with no extractedAt", so a run that does nothing
         * costs one indexed query.
         */
        name: 'memory-extract',
        pattern: '*/15 * * * *',  // every 15 minutes
        description: 'Extract per-person memory points from ended assistant conversations (#2671)',
        defaultPayload: {},
    },
    {
        /**
         * P5.4b — drain the Art 17 statement queue.
         *
         * Every 10 minutes rather than daily, because the number this feeds
         * is regulator-visible: P5's exit criterion is a median notice
         * handling time, measured from a statement's `createdAt` to its
         * `deliveredAt`. A nightly drain would add up to 24 hours of lag to
         * every statement for no operational gain.
         *
         * Not every 2 minutes either. The queue is empty almost always — a
         * moderation decision is a human act, not a stream — so a tighter
         * beat buys nothing and spends a worker slot the free pool is short
         * of.
         */
        name: 'statement-dispatch',
        pattern: '*/10 * * * *',  // every 10 minutes
        description: 'Deliver DSA Art 17 statements of reasons in the recipient\'s language (#1595)',
        defaultPayload: {},
    },
    {
        // #3848 — the reporter's half: Art 16(5) asks for it "without undue
        // delay", so it keeps `statement-dispatch`'s beat.
        name: 'notice-outcome-dispatch',
        pattern: '*/10 * * * *',  // every 10 minutes
        description: 'Tell signed-in reporters what became of their DSA notice (#3848)',
        defaultPayload: {},
    },
    {
        name: 'promotion-lead-retention',
        pattern: '30 3 * * *',    // daily at 03:30 UTC
        description:
            'Soft-delete promotion leads past the retention window, then purge those past the grace period',
        defaultPayload: {},
    },
    {
        // The privacy notice states the window from INSURANCE_LEAD_RETENTION_DAYS,
        // so this schedule is what makes that sentence true (owner, 2026-11-20).
        name: 'insurance-lead-retention',
        pattern: '40 3 * * *',    // daily at 03:40 UTC
        description: 'Delete insurance quote requests older than the retention window',
        defaultPayload: {},
    },
    {
        // The privacy notice states the window from REFERRAL_LEAD_RETENTION_DAYS
        // (#3653; owner, 2026-12-21: 180 days).
        name: 'referral-lead-retention',
        pattern: '50 3 * * *',    // daily at 03:50 UTC
        description: 'Delete «Покани земеделец» contact requests older than the retention window',
        defaultPayload: {},
    },
    {
        name: 'sharepoint-delta-sync-dispatch',
        pattern: '0 */4 * * *',   // every 4 hours
        description: 'Fan out a SharePoint delta sync per enabled connection (auto-import changed evidence files)',
        defaultPayload: {},
    },
    {
        name: 'lease-expiry-sweep',
        pattern: '0 7 * * *',     // daily at 07:00 UTC
        description: 'Scan parcel leases (аренда/наем) ending within 30 days and fire LEASE_EXPIRING notifications to tenant OWNER/ADMIN members',
        defaultPayload: {},
    },
    {
        // Speaks in June and July (#4096), and until 15 August when a handed-in application no longer matches (#4098).
        name: 'art70-reminder',
        pattern: '20 7 * * *',    // daily at 07:20 UTC
        description: 'Tell farms with rent contracts about the чл. 70 deadlines: contracts registered by 30 June, application by 31 July',
        defaultPayload: {},
    },
    {
        // Speaks around New Year, in February, May and August (#4110).
        name: 'law-reminder',
        pattern: '25 7 * * *',    // daily at 07:25 UTC
        description: 'Tell farms about the yearly legal dates before they pass: „бели петна“, unpaid аренда, subsidy applications and the анкетна карта, insurance papers',
        defaultPayload: {},
    },
    {
        name: 'expiry-reminder',
        pattern: '35 7 * * *',    // daily at 07:35 UTC
        description: 'Tell farms 30 days before, and once after, the expiry of plant protection products in stock and the next date on a machine maintenance record',
        defaultPayload: {},
    },
    {
        name: 'contract-delivery-window-sweep',
        pattern: '30 7 * * *',    // daily at 07:30 UTC
        description: 'Scan ACTIVE grain contracts whose delivery window closes within 14 days or has lapsed, and fire CONTRACT_DELIVERY_DUE notifications (carrying the outstanding tonnage) to tenant OWNER/ADMIN members',
        defaultPayload: {},
    },
    {
        name: 'reconcile-inventory-ledgers',
        pattern: '0 4 * * *',     // daily at 04:00 UTC
        description: 'Reconcile every tenant\'s stock ledger: hash-chain integrity + lot quantityOnHand vs SUM(transactions); log + alert on drift',
        defaultPayload: {},
    },
    {
        /*
         * #3549 — fetch the Copernicus elevation tiles that fields drawn since
         * the last run need. 03:35 UTC, clear of the 03:00 channel cards and
         * the 04:00 ledger reconcile; idempotent, so a missed day only delays.
         */
        name: 'dem-tile-sync',
        pattern: '35 3 * * *',
        description: 'Fetch the elevation tiles new fields need, for the slope read (#3549)',
        defaultPayload: {},
    },
    {
        /*
         * Knowledge chunks still without a vector: a failed or refused
         * `embed-chunks` run, or every farm chunk after a model switch.
         * Hourly, so a switch refills within the hour; a run with nothing to
         * do is two queries over small tables. It first writes again the
         * passages of articles that lost text (`runKnowledgeResync`).
         */
        name: 'embed-chunks-sweep',
        pattern: '25 * * * *',
        description: 'Embed farm knowledge chunks that still have no vector',
        defaultPayload: {},
    },
    {
        /*
         * #3575 — find landscape features on fields never scanned, or redrawn
         * since. 04:20 UTC, after the elevation sync; bounded per run.
         */
        name: 'landscape-feature-scan',
        pattern: '20 4 * * *',
        description: 'Detect ДЗЕС 8 landscape features on new or redrawn fields (#3575)',
        defaultPayload: {},
    },
    {
        /*
         * #3582 — 12 months of Sentinel-2 NDVI per parcel from the public
         * archive on AWS. 02:40 UTC; bounded, oldest-checked parcels first.
         */
        name: 'sentinel-ndvi-sync',
        pattern: '40 2 * * *',
        description: 'Keep 12 months of Sentinel-2 NDVI per parcel, from the public AWS archive (#3582)',
        defaultPayload: {},
    },
    {
        name: 'weather-pull',
        pattern: '0 6 * * *',     // daily at 06:00 UTC
        description: 'Pull daily weather (Open-Meteo) for every farm location, then evaluate spray-window, disease-risk and frost agro-signals',
        defaultPayload: {},
    },
    {
        // One weekly all-sources run (schedule names must be unique — see
        // bullmq-scheduler.test.ts). Weekly suffices for every source: EC
        // cereal/oilseed prices publish weekly, the own-listings median is a
        // weekly index, and Alpha Vantage commodities are MONTHLY-granularity
        // (so 2 AV requests/week sits trivially inside the 25 req/day budget).
        // Manual/targeted single-source runs use the `source` payload field.
        name: 'market-prices-pull',
        pattern: '30 5 * * 1',     // weekly Monday at 05:30 UTC
        // Names all six sources deliberately. It listed three, which read as
        // an exhaustive list and made the keyless diesel + fertiliser feeds
        // look like they were on some other schedule when their charts were
        // empty. `defaultPayload: {}` means no `source` filter, so the job
        // runs every one of them.
        description: 'Pull market prices (EC AGRI-food + EC Oil Bulletin + World Bank Pink Sheet + Alpha Vantage + Barchart + own-listings median) into the global market-price cache',
        defaultPayload: {},
    },
    // Intraday Barchart pull for near-real-time (10-15 min delayed) MATIF
    // futures — registered ONLY when BARCHART_API_KEY is set, so no empty
    // cron runs on deployments without the (licensed) feed. Every 20 min,
    // 08:00-17:59 UTC, Mon-Fri (≈ Euronext Paris grain hours + delay). A
    // getQuote batches all symbols in one request → ~150 requests/week; check
    // this against the Barchart plan's request budget before enabling.
    {
        name: 'market-prices-barchart' as JobName,
        pattern: '*/20 8-17 * * 1-5',
        description: 'Intraday pull of delayed Euronext MATIF futures (Barchart) into the global market-price cache',
        defaultPayload: {},
        enabled: Boolean(env.BARCHART_API_KEY),
    },
    {
        // TWICE a day (owner, 2026-12-09, #3473): about 07:00 and 15:00 Sofia
        // (05:00 and 13:00 UTC; an hour later by the clock in summer, which a
        // UTC cron cannot follow). It was once a day, so the «Начало» strip
        // showed the same news all day. The guidHash upsert makes a re-run
        // idempotent; the job prunes items older than 60 days and then ranks
        // the new ones (`rankRecentNews`).
        name: 'market-news-pull',
        pattern: '0 5,13 * * *',   // 05:00 and 13:00 UTC
        description: 'Aggregate free agri RSS/Atom feeds into the global market-news cache (Trends → News tab)',
        defaultPayload: {},
    },
    // Calendar roadmap PR 3 — daily AI extraction of subsidy/regulation
    // dates from the policy-category slice of the news cache above,
    // registered ONLY when ANTHROPIC_API_KEY is set, so a key-less
    // deployment never schedules an empty cron (mirrors the
    // market-prices-barchart / BARCHART_API_KEY carve-out above — and is
    // why 'news-event-extraction' is absent from the "exactly N scheduled
    // jobs" / "scheduled job names" assertions in
    // tests/regression/infrastructure-guards.test.ts, whose test env is
    // key-less). 06:15 UTC — 25 minutes after market-news-pull, so the
    // policy items it just aggregated are already in the cache.
    {
        name: 'news-event-extraction' as JobName,
        pattern: '15 6 * * *',     // daily at 06:15 UTC
        description: 'Extract subsidy/regulation calendar-event proposals from policy news via Claude Haiku (proposed, never auto-published)',
        defaultPayload: {},
        enabled: Boolean(env.ANTHROPIC_API_KEY),
    },
    {
        // WEEKLY sibling: government SUPPORT SCHEMES (ДФЗ / МЗХ / EC
        // measures a farm applies for) from the same policy slice.
        // Weekly because an application window is announced weeks or
        // months ahead — the daily job already covers the date-points
        // that move. Monday 06:30 UTC, after both market-news-pull
        // (05:50) and the daily extraction (06:15), so it reads a
        // cache that is already current.
        //
        // Key-gated with its sibling: a key-less deployment must never
        // RUN a cron that can only no-op — but it stays visible in
        // ALL_SCHEDULES so the reconcile knows the job exists.
        name: 'support-scheme-extraction' as JobName,
        pattern: '30 6 * * 1',    // weekly, Monday 06:30 UTC
        description: 'Extract government support-scheme proposals (ДФЗ/МЗХ/EC) from policy news via Claude Haiku (proposed, never auto-published)',
        defaultPayload: {},
        enabled: Boolean(env.ANTHROPIC_API_KEY),
    },
    {
        name: 'process-outbox',
        pattern: '*/5 * * * *',   // every 5 minutes
        description:
            'Put queued email on the wire. Before this existed the outbox was flushed only by `daily-evidence-expiry` at 06:00 UTC, so a notification enqueued at 07:00 waited 23 hours — measured on production rows, send latency was 15.35h min / 24.44h avg / 37.28h max, and every SENT row bore a 06:00 timestamp.',
        defaultPayload: {},
    },
    {
        name: 'zero-success-route-check',
        pattern: '45 6 * * *',    // daily at 06:45 UTC
        description:
            'Report API routes that took failures and ZERO successes over the last 24h — the shape of a client broken against an endpoint. An iOS client POSTing a body missing a required field made /api/t/{slug}/insurance/leads 400 on every call for weeks; to the one GCP uptime check on /api/readyz, a route failing 100% of the time is indistinguishable from a route nobody calls.',
        defaultPayload: {},
    },
    {
        name: 'daily-evidence-expiry',
        pattern: '0 6 * * *',     // daily at 06:00 UTC
        description: 'Sweep expiring evidence at 30/7/1 day thresholds + flush outbox',
        defaultPayload: {},
    },
    {
        name: 'data-lifecycle',
        pattern: '0 3 * * *',     // daily at 03:00 UTC
        description: 'Purge soft-deleted records, expired evidence, and run retention sweep',
        defaultPayload: { dryRun: false },
    },
    {
        name: 'task-due-notification',
        // Daily at 08:00 in the configured local zone (NOTIFICATIONS_TZ,
        // default Europe/London) — the start of the working day, and
        // the same zone the windows are classified in so a task due
        // near local midnight is bucketed by the local calendar day.
        // Creates one in-app TASK_DUE notification per task at each of
        // three reminder windows: one week before, one day before, and
        // on the day the task's `dueAt` falls. Idempotent by local-tz
        // day — re-running is safe (dedupeKey unique index absorbs
        // repeats).
        pattern: '0 8 * * *',
        tz: env.NOTIFICATIONS_TZ,
        description:
            'Create in-app TASK_DUE notifications for tasks one week before, one day before, and on their due date.',
        defaultPayload: {},
    },
    {
        /**
         * #3654 — «Нужно ли е уведомление в ЕПОРД?» for planned sprayings
         * whose day is 3–15 days ahead. Daily at 07:30 Sofia, in the morning
         * before a farmer plans the week; once per task per person, so the
         * schedule only decides WHEN the first and only notice lands.
         */
        name: 'epord-reminder',
        pattern: '30 7 * * *',
        tz: 'Europe/Sofia',
        description: 'Ask whether a ЕПОРД beekeepers\' notice is needed for planned sprayings 3–15 days ahead (#3654)',
        defaultPayload: {},
    },
    {
        name: 'retention-sweep',
        pattern: '0 4 * * *',     // daily at 04:00 UTC
        description: 'Archive evidence with elapsed retention periods',
        defaultPayload: {},
    },
    {
        name: 'evidence-stale-review-sweep',
        // 04:30 UTC — after retention-sweep (04:00) so an archived row is
        // already out of scope, and before notification-dispatch (07:00) so
        // the same day's digest reports the rows this sweep just flipped.
        pattern: '30 4 * * *',
        description: 'Flip APPROVED evidence past its nextReviewDate to NEEDS_REVIEW',
        defaultPayload: {},
    },
    {
        name: 'notification-dispatch',
        pattern: '0 7 * * *',     // daily at 07:00 UTC (single-pass: runs monitors internally)
        description: 'Single-pass pipeline: run all monitors → group by owner → dispatch digest notifications. Replaces separate monitor+dispatch schedule to prevent duplicate DB scans.',
        defaultPayload: {},
    },
    {
        name: 'mail-canary',
        pattern: '0 */6 * * *',   // every 6 hours, on the hour
        description:
            'Send one message to MAIL_CANARY_TO to prove the mail SEND path works. Proves the provider ACCEPTED it, not that it was delivered — see the job docblock.',
        defaultPayload: {},
    },
    {
        name: 'unverified-account-sweep',
        pattern: '30 4 * * *',    // daily at 04:30 UTC, before the other sweeps
        description:
            'Delete accounts that never verified their email after a 7-day grace period. Skips any account holding a farm or org membership — see the job docblock.',
        defaultPayload: {},
    },
    {
        name: 'exchange-expiry-sweep',
        pattern: '0 5 * * *',     // daily at 05:00 UTC
        description:
            'Flip ACTIVE Exchange listings past their `expiresAt` to EXPIRED (+ one audit row per transition).',
        defaultPayload: {},
    },
    {
        name: 'compliance-snapshot',
        pattern: '0 5 * * *',     // daily at 05:00 UTC (before dashboard traffic)
        description: 'Generate daily ComplianceSnapshot for trend reporting. Idempotent — safe to re-run.',
        defaultPayload: {},
    },
];


/**
 * The schedules this environment should REGISTER and RUN.
 *
 * Derived from `ALL_SCHEDULES` rather than maintained beside it, so the two
 * cannot drift. Semantics are unchanged from before #803: a key-gated entry is
 * absent here when its key is absent, so `registerAll` does not register it and
 * `runAll` does not execute it.
 *
 * Use this for "what should run". Use `ALL_SCHEDULE_NAMES` for "what jobs exist"
 * — a reconcile that deletes must ask the second question, never the first.
 */
export const SCHEDULED_JOBS: ScheduleDefinition[] = ALL_SCHEDULES.filter(
    (s) => s.enabled !== false,
);

/**
 * Every schedule name the code defines, INDEPENDENT of environment.
 *
 * This is the set a reconcile may treat as "known". Keying removal on
 * `SCHEDULED_JOBS` instead would delete `market-prices-barchart`,
 * `news-event-extraction` and `support-scheme-extraction` from Redis the first
 * time the scheduler runs without their API keys — silently, and
 * indistinguishably from those jobs having been deleted from the code.
 */
export const ALL_SCHEDULE_NAMES: readonly string[] = ALL_SCHEDULES.map(
    (s) => s.name,
);
