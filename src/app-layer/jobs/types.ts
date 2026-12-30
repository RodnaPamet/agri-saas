/**
 * Job Types — Typed Payload Contracts
 *
 * Every async job in the system is defined here with a unique name,
 * a serialization-safe payload interface, and default queue options.
 *
 * Rules:
 *   1. Job names are string literals (no enums — easier to grep/trace)
 *   2. Payloads MUST be JSON-serializable (no Date objects, no functions, no classes)
 *   3. Each job name maps to exactly one payload type via JobPayloadMap
 *   4. Add new jobs by extending JobPayloadMap + registering a processor
 *
 * TENANT ISOLATION (CRITICAL):
 *   5. Every tenant-scoped payload MUST include `tenantId?: string`
 *   6. Executors MUST pass payload.tenantId to the service layer
 *   7. Services MUST apply tenantId to ALL Prisma where clauses
 *   8. NEVER use `_payload` (unused parameter) in executors — this silently
 *      drops tenantId and causes all-tenant scans
 *   9. Regression tests in `tests/unit/job-tenant-isolation-regression.test.ts`
 *      enforce these rules automatically
 *
 * @module app-layer/jobs/types
 */

// ─── Unified Job Run Result ───

/**
 * Universal result contract returned by every scheduled job executor.
 * Provides a consistent shape for observability, logging, and
 * downstream consumers (dashboards, audit logs, alerting).
 *
 * All fields are JSON-serializable.
 */
export interface JobRunResult {
    /** The job name that produced this result */
    jobName: string;
    /** Unique identifier for this particular execution */
    jobRunId: string;
    /** Whether the job completed without throwing */
    success: boolean;
    /** ISO timestamp of when execution started */
    startedAt: string;
    /** ISO timestamp of when execution finished */
    completedAt: string;
    /** Execution duration in milliseconds */
    durationMs: number;
    /** Number of items scanned/inspected during the run */
    itemsScanned: number;
    /** Number of items that triggered an action (e.g. notified, archived, purged) */
    itemsActioned: number;
    /** Number of items skipped (duplicate, already processed, etc.) */
    itemsSkipped: number;
    /** Optional error message if success=false */
    errorMessage?: string;
    /**
     * Stable code for the failure, when the thrower named itself (#1447).
     *
     * `errorMessage` is English free text — fine for a log line, and it was
     * the ONLY thing a farmer polling an import ever saw, because BullMQ
     * persists `err.message` as `failedReason` and nothing else. A code lets
     * a client say the same thing in its own language; the message stays as
     * the fallback for a code the client does not recognise.
     *
     * Present only for a `CodedFailure` (see `@/lib/errors/coded-failure`) —
     * absent for an arbitrary crash, which has no code to publish.
     */
    errorCode?: string;
    /**
     * The scalars behind `errorCode` — a count, a limit, a format — for a
     * client composing its own sentence. Never personal, same rule as the
     * request-path `params` the error envelope documents.
     */
    errorParams?: Readonly<Record<string, string | number>>;
    /** Optional structured details (job-specific payload) */
    details?: Record<string, unknown>;
}

// ─── Normalized Due Item Output ───

/**
 * Entity types that can have due/expiring items.
 * Used for downstream notification grouping.
 */
/**
 * The entity kinds a monitor job can flag as due.
 *
 * Exactly two, and they correspond one-to-one with the two surviving
 * producers: `evidence-expiry-monitor` emits EVIDENCE,
 * `deadline-monitor` emits TASK. The union carried seven more —
 * PRACTICE, POLICY, VENDOR, RISK, TEST_PLAN, TREATMENT_PLAN,
 * TREATMENT_MILESTONE — for some time after the jobs that produced them
 * were deleted, which made it look like the digest pipeline handled
 * cases no code could reach.
 *
 * Add a member only together with the producer that emits it;
 * `tests/unit/due-item-ownership-guard.test.ts` asserts the
 * correspondence in both directions.
 */
export type MonitoredEntityType = 'EVIDENCE' | 'TASK';

/**
 * Urgency classification for due items.
 *   OVERDUE  — already past its deadline
 *   URGENT   — within 7 days
 *   UPCOMING — within 30 days
 */
export type DueItemUrgency = 'OVERDUE' | 'URGENT' | 'UPCOMING';

/**
 * Normalized due/expiring item — the universal output of all monitors.
 *
 * Designed for downstream consumption:
 *   - Group by tenantId + ownerUserId → per-user digest
 *   - Group by entityType → summary dashboards
 *   - All fields are JSON-serializable
 */
/**
 * A reason to show a recipient, deferred until their locale is known.
 *
 * Kept JSON-serializable like the rest of `DueItem` — these cross a job
 * boundary as plain data.
 */
export interface DueItemReason {
    /** Key suffix under `notificationEmail.digest.reason.` */
    key: string;
    /** Interpolation params for that key. */
    params?: Record<string, string | number>;
}

export interface DueItem {
    /** Entity type being monitored */
    entityType: MonitoredEntityType;
    /** Database ID of the entity */
    entityId: string;
    /** Tenant that owns this entity */
    tenantId: string;
    /** Human-readable name/title */
    name: string;
    /**
     * Why this item is flagged — a TRANSLATION DESCRIPTOR, not a sentence.
     *
     * It used to be rendered English prose (`Task overdue by 3 day(s)`), and
     * that could not be localised at the point it is built (#694). A monitor
     * produces each item ONCE, and the digest can route that same item to
     * several recipients whose `uiLanguage` differs — so the language cannot
     * be decided here. Only the digest knows who is reading.
     *
     * `key` is resolved under `notificationEmail.digest.reason.*` and `params`
     * is interpolated, both by `translateFor` at render time.
     */
    reason: DueItemReason;
    /** Urgency classification */
    urgency: DueItemUrgency;
    /** The date that drives this due item (ISO string) */
    dueDate: string;
    /** Days remaining (negative = overdue) */
    daysRemaining: number;
    /** Owner user ID (for notification routing), if known */
    ownerUserId?: string;
}

// ─── Job Payload Definitions ───

/** Health check / smoke test job */
export interface HealthCheckPayload {
    /**
     * ISO timestamp of when the job was enqueued.
     *
     * OPTIONAL because the job's only real producer does not send it: the
     * `health-check` schedule (#809) enqueues `defaultPayload`, which is `{}`
     * for every entry in `ALL_SCHEDULES`. Nothing caught the mismatch because
     * `defaultPayload` is typed `Record<string, unknown>`, so no schedule is
     * checked against its job's payload type. The executor only echoes this
     * value back, so absent is harmless — but the declaration should say what
     * is actually sent.
     */
    enqueuedAt?: string;
    /** Optional message for testing */
    message?: string;
}

/** Automation runner — executes scheduled practice checks */
export interface AutomationRunnerPayload {
    tenantId?: string;
    dryRun?: boolean;
}

/**
 * Evidence stale-review sweep — flips APPROVED rows whose `nextReviewDate`
 * has passed to NEEDS_REVIEW.
 *
 * The usecase was written in 2026-05 and never registered, so it had zero
 * callers: evidence aged past its review date while still reading APPROVED,
 * and readiness went on counting it as fresh. Registering it is what makes
 * `nextReviewDate` mean anything.
 */
export interface EvidenceStaleReviewSweepPayload {
    /** Scope to one tenant. Omit to sweep all. */
    tenantId?: string;
}

/** Daily evidence expiry — sweeps and notifies */
export interface DailyEvidenceExpiryPayload {
    tenantId?: string;
    skipOutbox?: boolean;
}

/**
 * Outbox flush — the job that actually puts queued email on the wire.
 *
 * `limit` bounds one sweep. It is a bound, not a target: the sweep runs every
 * few minutes, so anything left over goes out on the next tick rather than
 * making a single run unbounded.
 */
/**
 * One push delivery, to ONE person, over every transport they hold — P7.4.
 *
 * Deliberately not a list of recipients. BullMQ retries a whole job, so a
 * multi-recipient payload would re-send to everyone when one person's device
 * failed. One job per recipient keeps a retry honest; see `push-send.ts`.
 *
 * Carries the prose rather than a notification id, because the row is written
 * by the producer in its own short transaction and the two are not ordered
 * against each other — a job that re-read the row could find it not yet
 * visible. The prose is already server-authored copy (`title`/`message` on
 * `Notification`), so nothing is lost by passing it.
 */
export interface PushSendPayload {
    tenantId: string;
    /** The person being notified — never the actor. */
    recipientUserId: string;
    title: string;
    body: string;
    /** Root-relative, or null for a notification with no target. */
    link: string | null;
    /**
     * One key for both transports: the Web Push `tag` and the APNs
     * `apns-collapse-id`. Both mean "replace my previous one", so a second
     * notification about the same subject supersedes the first rather than
     * stacking — and giving them one field is what keeps the two platforms
     * coalescing on the same boundary.
     */
    collapseKey: string;
}

/**
 * One PERSON-SCOPED notification for one person — #2987.
 *
 * `PushSendPayload` without the `tenantId`, and the absence is the whole
 * point rather than an omission: a channel mention, a channel reply and a
 * direct message carry no farm (P9.1's five tables, P8.1's four), so there is
 * no tenant to put here. Resolving one from the recipient is P5.4a's
 * invent-a-tenant mistake, and it would also pick WRONG — the push
 * registration route is tenant-scoped, so a person in three farms may hold a
 * `PushSubscription` row under only one of them.
 *
 * A SEPARATE type rather than `tenantId?: string`, because an optional tenant
 * would make every reader of `PushSendPayload` ask whether this one has it,
 * and `job-scope-audit` looks for the tenant axis AT the executor — an
 * optional field there reads exactly like an executor that forgot to scope.
 */
export interface PersonPushSendPayload {
    /** The person being notified — never the actor. */
    recipientUserId: string;
    title: string;
    body: string;
    /**
     * The target page WITHOUT its `/t/{slug}` prefix — `/channels/{id}`,
     * `/exchange/threads/dm/{id}` — or null for a notification that
     * navigates nowhere.
     *
     * It is a PATH and not a link because the farm is not knowable here. A
     * channel post and a direct message are tenantless, so the enqueuing
     * usecase has no slug to write; `runPersonPushSend` resolves one for the
     * RECIPIENT and composes the link, and sends no link at all when it
     * cannot. #2932 is what a bare path costs: `push-summary` sent
     * `/notifications`, which is not a page — 404 on the web, and on iOS a
     * push that merely opened the app.
     */
    farmRelativePath: string | null;
    /** The Web Push `tag` and the APNs `apns-collapse-id`, as one field. */
    collapseKey: string;
    /**
     * WHAT this push is about, in pieces — so quiet hours can hold it and the
     * 06:00 summary can rebuild a destination (#3020).
     *
     * `farmRelativePath` above is a composed path and deliberately not the
     * source of truth here: parsing a path back into ids is the #1087 shape in
     * reverse, and a route that moves would silently change what a stored
     * deferral points at.
     *
     * OPTIONAL only for the deploy window. A payload enqueued by the previous
     * image carries none, and `runPersonPushSend` then writes a deferral row
     * with no destination rather than dropping it — so the person is still
     * COUNTED in their summary and simply gets no link, which is exactly the
     * several-items behaviour. Both producers pass it, enforced by the type at
     * their call sites.
     */
    subject?: PersonPushSubject;
    /**
     * This push is the 07:15 digest itself (#3860), so it still goes to a
     * person who chose the digest over single pushes.
     */
    isDigest?: boolean;
    /**
     * P11.2 — ISO instant the message or post was COMMITTED, so the delivery
     * SLO can time commit → sent. Optional, like `subject`, for the deploy
     * window: a payload from the previous image is simply not sampled.
     */
    occurredAt?: string;
    /**
     * A channel event the 30 s throttle HELD (owner ruling 2026-12-21). In
     * quiet hours the job records it as a deferral like any other push; by day
     * it sends nothing, because `channel-push-trailing` tells the person about
     * the window's held events in one push. The 06:00 summary counts DISTINCT
     * posts, since a post can also get a row from the trailing job.
     */
    throttled?: true;
    /**
     * The end-of-window push itself. Never deferred and never writes a row:
     * the trailing job writes the rows for what it drains in its own night
     * branch. If quiet hours begin between that job's check and this send,
     * the result carries `quietHoursBegan` and the job throws, so its retry
     * takes the night branch.
     */
    trailing?: true;
}

/**
 * The end of a channel push window that held at least one event — owner
 * ruling 2026-12-21. Deduplicated by `jobId` per (person, channel, window).
 */
export interface ChannelPushTrailingPayload {
    recipientUserId: string;
    channelId: string;
    /** The held window's id, which keys its held-post set in Redis. */
    windowId: string;
}

/**
 * The identity of a person-scoped push's subject, for #3020's deferral rows.
 *
 * A discriminated union rather than three nullable ids, so "a mention with no
 * post" is not expressible — the summary's link rule reads these fields and a
 * half-filled subject would produce a link to nowhere.
 */
export type PersonPushSubject =
    | { kind: 'CHANNEL_MENTION' | 'CHANNEL_REPLY'; channelId: string; postId: string }
    | { kind: 'DIRECT_MESSAGE'; conversationId: string };

/**
 * #3020 — one summary push for everything quiet hours held back from a person.
 *
 * `nightKey` identifies the night that scheduled it and is what makes the
 * BullMQ `jobId` idempotent, so the fifth mention of a night cannot schedule a
 * fifth summary. It is deliberately NOT the read key: the job reads every
 * UNDELIVERED row for the person, so a night whose send failed is recovered by
 * the next one rather than being lost.
 */
export interface PersonPushSummaryPayload {
    recipientUserId: string;
    nightKey: string;
}

/**
 * The 06:00 summary for one person's quiet-hours window — P7.5 (#1994).
 *
 * Carries the night rather than a list of notifications, and that is the
 * design: the summary is a COUNT taken when the job runs, from
 * `Notification` rows that already exist, not a stored list assembled as they
 * arrived. A stored list would have to be kept in step with reads, so somebody
 * who cleared their bell at 02:00 would still be told about ten things at
 * 06:00. Counting at fire time cannot drift because there is nothing to drift
 * from.
 *
 * One job per (person, night), enforced by a deterministic BullMQ `jobId` at
 * the enqueue site. The fifth notification of the night must not schedule a
 * fifth summary.
 */
export interface PushSummaryPayload {
    tenantId: string;
    recipientUserId: string;
    /**
     * `YYYY-MM-DD` of the EVENING the window opened — `quietNightKey`'s
     * output. Names one night across midnight, which a calendar date cannot.
     */
    nightKey: string;
}

export interface ProcessOutboxPayload {
    /** Max rows to drain in one sweep. Default: 100. */
    limit?: number;
}

/**
 * Zero-success route check — the daily "is a client broken against this
 * endpoint?" sweep.
 *
 * No tenant axis, and that is not an omission: the counters it reads are
 * keyed by normalised ROUTE (`/api/t/:tenantSlug/...`), with the tenant
 * slug deliberately collapsed out for cardinality. A broken client is a
 * property of the endpoint, not of a tenant.
 */
export interface ZeroSuccessRouteCheckPayload {
    /** Hours of request-outcome history to fold. Default 24. */
    windowHours?: number;
    /** Failures a route needs before a zero-success window is reported. Default 5. */
    minFailures?: number;
}

/** Data lifecycle — retention sweep and purge */
export interface DataLifecyclePayload {
    tenantId?: string;
    dryRun?: boolean;
}

/** Policy review reminder */
export interface PolicyReviewReminderPayload {
    tenantId?: string;
}

/** Task-due notification — in-app deadline reminders (7d / 1d / due day) */
export interface TaskDueNotificationPayload {
    /** Optional: scope the scan to a single tenant. Omit for the
     *  system-wide nightly scan. */
    tenantId?: string;
}

/** Evidence retention sweep */
export interface RetentionSweepPayload {
    tenantId?: string;
    dryRun?: boolean;
}

/**
 * Promotion-lead retention sweep. No tenantId: leads span every tenant and the
 * sweep decides purely from timestamps, so it runs globally in one pass.
 */
export interface PromotionLeadRetentionPayload {
    dryRun?: boolean;
}

/**
 * Insurance-lead retention sweep. No tenantId, for the promotion-lead reason:
 * leads span every tenant and the decision is `createdAt` alone.
 */
export interface InsuranceLeadRetentionPayload {
    dryRun?: boolean;
}

/** Referral-lead retention (#3653): `ReferralLead` past 180 days, decided on `createdAt`. */
export interface ReferralLeadRetentionPayload {
    dryRun?: boolean;
}

/** Vendor renewal/review deadline monitor */
export interface VendorRenewalCheckPayload {
    tenantId?: string;
}

/** Deadline monitor — practices, policies, tasks, risks, test plans */
export interface DeadlineMonitorPayload {
    tenantId?: string;
    /** Detection windows in days. Default: [30, 7, 1] */
    windows?: number[];
}

/** Evidence expiry monitor — expiring/expired evidence detection */
export interface EvidenceExpiryMonitorPayload {
    tenantId?: string;
    /** Detection windows in days. Default: [30, 7, 1] */
    windows?: number[];
}

/** Notification dispatch — monitor → grouped digest → outbox pipeline */
/**
 * DSA Art 17 statement dispatch (P5.4b, #1595).
 *
 * `StatementOfReasons` rows with `deliveredAt` NULL are the queue —
 * `NotificationOutbox` cannot carry these because it is tenant-scoped and a
 * statement is addressed to a person who may hold no farm.
 */
export interface StatementDispatchPayload {
    /** Cap for this run. Defaults to 50. */
    limit?: number;
}

/**
 * Telling reporters the decision on their notice (#3848). The queue is decided
 * `ContentReport` rows with a reporter and no `outcomeNotifiedAt`.
 */
export interface NoticeOutcomeDispatchPayload {
    /** Cap for this run. Defaults to 50. */
    limit?: number;
}

/**
 * Shadow scoring of DSA notices (P5.5b, #1596).
 *
 * No `tenantId`: a notice is person-scoped, and the anonymous Art 16 path has
 * no user at all. Recorded in both job tenant-scope audits with that reason.
 */
/**
 * The 30-day erasure sweep (P5.6b, #1597).
 *
 * No `tenantId`: an account erasure is about a PERSON, and the person may hold
 * several farms or none. Recorded in both job tenant-scope audits.
 */
/**
 * The moderation triage alert (P5.8, #1599).
 *
 * No `tenantId`: a notice belongs to no farm, and the alert goes to the
 * PLATFORM contact point. Recorded in both job tenant-scope audits.
 */
export interface NoticeTriageAlertPayload {
    limit?: number;
}

/** P10.5 §1b — batched staff alert about referral leads. */
export interface ReferralLeadAlertPayload {
    limit?: number;
}

/** P11.8 — the launch rollback guard. Takes nothing: it reads the launch chain. */
export type LaunchRollbackGuardPayload = Record<string, never>;

/** «Нужно ли е уведомление в ЕПОРД?» (#3654). Omit `tenantId` for every farm. */
export interface EpordReminderPayload {
    tenantId?: string;
}

export interface AccountErasureSweepPayload {
    /** Cap for this run. Defaults to 25. */
    limit?: number;
}

/** Erases farms deleted more than `FARM_RETENTION_DAYS` ago, once its flag is on. */
export interface FarmErasureSweepPayload {
    /** Cap for this run. Defaults to 5. */
    limit?: number;
}

/** Notes and sends whatever is missing; there is nothing to choose (#3762). */
export type DeletionLedgerPayload = Record<string, never>;

/** Deletes public-page images unused for `FARM_MEDIA_UNUSED_DAYS`, once its flag is on (#3806). */
export interface FarmMediaRetentionPayload {
    /** Images for this run. Defaults to 200. */
    limit?: number;
    /** Force a dry run. Only the flag can turn deletion on. */
    dryRun?: boolean;
}

/**
 * The usage-event retention sweep (#493).
 *
 * All three fields are overrides for tests. A run with an empty payload uses
 * the 90-day period from `USAGE_EVENT_RETENTION_DAYS`, which is shared with the
 * privacy notice so the two cannot drift.
 */
/** #3676: DSA trust & safety records past six years. */
export interface DsaRecordRetentionPayload {
    dryRun?: boolean;
}
/** DSA Art 24(3) (#3703): record closed months' active-recipient counts. */
export type DsaRecipientCountPayload = Record<string, never>;

/** Personal-data retention (owner rulings 2026-12-22). */
export interface PersonalDataRetentionPayload {
    /** Force a dry run. Enforcement is each kind's `privacy.retention-*` flag alone. */
    dryRun?: boolean;
}

export interface UsageEventRetentionPayload {
    /** Rows per statement. Defaults to 5000. */
    chunk?: number;
    /** Statements this run. Defaults to 20, bounding the worst run. */
    maxChunks?: number;
    /** Override the cutoff instant. Defaults to now minus 90 days. */
    before?: string;
}

/**
 * The Drive-copy drain (#2495 step 4).
 *
 * No `documentId`. `driveState = PENDING` is the queue, so a payload naming one
 * document would be a second, lossy way to say what a durable column already
 * says — and an enqueue that went missing would leave the row PENDING for ever,
 * which the retention sweep DEFERS, so the bytes would never expire either.
 */
export interface DocumentDriveCopySweepPayload {
    /** Cap for this run. Defaults to 100. */
    limit?: number;
}

export interface DocumentRetentionSweepPayload {
    /** Cap for this run. Defaults to 200. */
    limit?: number;
    /**
     * Treat this day key as today. TESTS ONLY.
     *
     * The sweep's whole correctness is a comparison against the farm's
     * calendar day, so a test that cannot move that day can assert the shape
     * of the query and nothing about its verdict. Not reachable from the
     * schedule, whose `defaultPayload` is `{}`.
     */
    today?: string;
}

export interface NoticeScorePayload {
    /** Cap for this run. Defaults to 20. */
    limit?: number;
}

export interface MachineAreaAlertPayload {
    /** Limit to one tenant. Default: every tenant with a recent fix. */
    tenantId?: string;
    /** Override "now" — tests only. */
    now?: string;
}

export interface MachinePositionSweepPayload {
    /** Cap for this run. Defaults to 50,000 rows. */
    limit?: number;
    /** Override "today" — tests only. */
    today?: string;
}

export interface WorkedParcelDerivationPayload {
    /** Limit to one tenant. Default: every tenant that reported that day. */
    tenantId?: string;
    /**
     * The Europe/Sofia calendar day, `YYYY-MM-DD`. Defaults to YESTERDAY in
     * Sofia: the job runs after midnight, and deriving "today" would process a
     * day still in progress and have to be re-run.
     */
    date?: string;
}

export interface ChannelAutoHidePayload {
    /** How many candidate posts one run considers. Defaults to 50. */
    limit?: number;
}

export interface MemoryExtractPayload {
    /** Conversations per run. Defaults to 20. */
    limit?: number;
    /**
     * Quiet minutes after which a conversation counts as ENDED. Defaults to 30.
     *
     * Overridable for a backfill and for tests. It is the whole definition of
     * "the conversation finished" — nothing fires when a person puts their
     * phone down, so there is no event to hook and this number is the event.
     */
    idleMinutes?: number;
}

export interface NotificationDispatchPayload {
    tenantId?: string;
    /** Which categories to dispatch. Default: all */
    categories?: ('DEADLINE_DIGEST' | 'EVIDENCE_EXPIRY_DIGEST')[];
    /** Detection windows in days. Default: [30, 7, 1] */
    windows?: number[];
}

/** Daily compliance snapshot — KPI trend storage */
export interface ComplianceSnapshotPayload {
    tenantId?: string;
    /** Override snapshot date (ISO string). Default: today UTC */
    date?: string;
}


/**
 * Epic B.3 — Master-KEK rotation, per-tenant scope.
 *
 * Enqueued by the tenant admin API after an operator has staged
 * `DATA_ENCRYPTION_KEY_PREVIOUS` alongside the new
 * `DATA_ENCRYPTION_KEY`. The job:
 *   1. Re-wraps the tenant's `encryptedDek` under the primary KEK.
 *   2. Re-encrypts every v1 ciphertext belonging to this tenant
 *      under the primary KEK.
 *
 * Idempotent — the dual-KEK fallback transparently decrypts whatever
 * state the row is in, so a re-run after a crash continues from
 * wherever the last batch stopped.
 */
export interface KeyRotationPayload {
    tenantId: string;
    /** User who initiated — attribution on audit-log entries. */
    initiatedByUserId: string;
    /** Upstream request id for log correlation. */
    requestId?: string;
}

/**
 * Per-tenant DEK rotation re-encrypt sweep.
 *
 * Enqueued by `rotateTenantDek` after the atomic DEK swap. The job:
 *   1. Walks every (model, field) in the encrypted-fields manifest
 *      that has a `tenantId` column.
 *   2. For each row carrying a v2 ciphertext, decrypts under the
 *      previous DEK and re-encrypts under the new primary DEK.
 *   3. On completion, clears `Tenant.previousEncryptedDek` to NULL
 *      and invalidates the previous-DEK cache for that tenant.
 *
 * Idempotent — the dual-DEK fallback in the encryption middleware
 * means rows already rewritten under the new primary stay readable
 * if the job re-runs after a crash. The job's own decrypt path uses
 * the previous DEK directly (not the fallback) because rows that
 * primary-decrypt successfully are by definition NOT what we're
 * sweeping for.
 *
 * Mid-flight reads remain correct via the middleware's
 * `decryptWithKeyOrPrevious` fallback (the previous DEK stays
 * resolvable until the final UPDATE clears `previousEncryptedDek`).
 */
export interface TenantDekRotationPayload {
    tenantId: string;
    /** User who initiated — attribution on audit-log entries. */
    initiatedByUserId: string;
    /** Upstream request id for log correlation. */
    requestId?: string;
    /** Override SELECT batch size per (model, field). Default 500. */
    batchSize?: number;
}

/**
 * Bulk-import evidence from a tenant-scoped staged ZIP archive.
 *
 * The HTTP layer stages the upload to storage (domain
 * `evidence-import-staging`) and enqueues this job; the worker
 * extracts, validates each entry against the safety bounds, and
 * funnels accepted entries through the canonical
 * `uploadEvidenceFile` usecase so business rules (MIME allowlist,
 * size cap, dedup, audit trail) stay identical to the single-file
 * upload path.
 *
 * Payload is JSON-serialisable per the JobPayloadMap rule — no Date
 * objects, no Buffers, no functions. The actual ZIP bytes live in
 * storage at `stagingPathKey`; the worker streams them back.
 */
export interface EvidenceImportPayload {
    /** Tenant whose evidence will be enriched. Required for isolation. */
    tenantId: string;
    /** User who uploaded the bundle — used for actor attribution + perm gate. */
    initiatedByUserId: string;
    /** Storage key of the staged ZIP (under `evidence-import-staging`). */
    stagingPathKey: string;
    /** Storage `FileRecord.id` of the staging upload, deleted on success. */
    stagingFileRecordId: string;
    /** Optional retention date applied to every extracted evidence. */
    retentionUntilIso?: string | null;
    /** Optional category tag applied to every extracted evidence. */
    category?: string | null;
    /** Optional log-correlation id from the upstream HTTP request. */
    requestId?: string;
}

/** Webhook-driven sync pull */
export interface SyncPullPayload {
    ctx: {
        tenantId: string;
        userId: string;
        requestId: string;
        role: string;
        permissions: {
            canRead: boolean;
            canWrite: boolean;
            canAdmin: boolean;
            canAudit: boolean;
            canExport: boolean;
        };
    };
    mappingKey: {
        tenantId: string;
        provider: string;
        connectionId?: string;
        localEntityType: string;
        localEntityId: string;
        remoteEntityType: string;
        remoteEntityId: string;
    };
    remoteData: Record<string, unknown>;
    remoteUpdatedAtIso: string;
}

// ─── Job Name → Payload Map ───

/**
 * Central registry of all job names and their corresponding payload types.
 * This is the single source of truth for job typing across the system.
 *
 * To add a new job:
 *   1. Define a payload interface above
 *   2. Add an entry to this map
 *   3. Register a processor in the worker
 */
/** SP-3 — delta sync for one SharePoint connection. */
export interface SharePointDeltaSyncPayload {
    tenantId: string;
    connectionId: string;
    /** Member to attribute the re-imports to (an admin of the tenant). */
    actorUserId: string;
    triggeredBy: 'scheduled' | 'manual';
    requestId?: string;
}

/** SP-3 — fan-out cron: enqueue a delta sync per enabled SharePoint connection. */
export interface SharePointDeltaSyncDispatchPayload {
    requestId?: string;
}

/** SP-4 — pull a changed policy from SharePoint (enqueued by the Graph webhook). */
export interface SharePointPolicyPullPayload {
    tenantId: string;
    policyId: string;
    requestId?: string;
}

/** SP-4 — daily cron: renew every active policy Graph subscription (cross-tenant). */
export interface SharePointSubscriptionRenewPayload {
    requestId?: string;
}

/** Land admin — daily cross-tenant lease-expiry sweep + LEASE_EXPIRING alerts. */
export interface LeaseExpirySweepPayload {
    tenantId?: string;
    withinDays?: number;
}

/** чл. 70 ППЗСПЗЗ (#4096): the June and July deadlines, told to farms with contracts. */
export interface Art70ReminderPayload {
    tenantId?: string;
}

/** The yearly dates of the land and subsidy laws (#4110), told in the weeks before each. */
export interface LawReminderPayload {
    tenantId?: string;
}

/** Products and machine inspections that run out (#4110), told before and after the day. */
export interface ExpiryReminderPayload {
    tenantId?: string;
}

/** Grain fulfilment — daily cross-tenant sweep of ACTIVE contracts whose
 *  delivery window is closing or lapsed + CONTRACT_DELIVERY_DUE alerts. */
export interface ContractDeliveryWindowSweepPayload {
    tenantId?: string;
    withinDays?: number;
}

/** Data-integrity — daily cross-tenant stock-ledger reconciliation (chain + balances). */
export interface ReconcileInventoryLedgersPayload {
    tenantId?: string;
}

/**
 * Agro-intel — daily cross-tenant weather pull (Open-Meteo) + agro-signal
 * evaluation. Scoped to one tenant when `tenantId` is set, else every
 * tenant that owns a Location.
 */
/**
 * dem-tile-sync — fetch the elevation tiles new fields need (#3549).
 *
 * Tenantless: `DemTile` / `DemRaster` are one global terrain catalogue.
 */
export interface DemTileSyncPayload {
    /** No arguments — "needed" is read from every live parcel's outline. */
    _?: never;
}

/**
 * landscape-feature-scan — ДЗЕС 8 landscape features from canopy heights
 * (#3575). Both set: one parcel. Neither: the nightly sweep across farms.
 */
export interface LandscapeFeatureScanPayload {
    tenantId?: string;
    parcelId?: string;
}

/**
 * sentinel-ndvi-sync — 12 months of Sentinel-2 NDVI per parcel (#3582).
 * Both set: one parcel. Neither: the nightly sweep.
 */
export interface SentinelNdviSyncPayload {
    tenantId?: string;
    parcelId?: string;
}

export interface WeatherPullPayload {
    tenantId?: string;
}

/**
 * Market-price trends — weekly/daily pull of the price sources into the
 * GLOBAL MarketPriceSeries/Point cache. `source` scopes the run to one
 * source; omit to run every one.
 *
 *   'ec'           EC AGRI-food weekly cereal + oilseed prices
 *   'av'           Alpha Vantage daily reference futures
 *   'barchart'     Barchart quotes
 *   'listings'     k-anonymised own-listings median
 *   'oil-bulletin' EC Weekly Oil Bulletin — road DIESEL, both tax stages
 *   'world-bank'   World Bank Pink Sheet — urea + DAP only, monthly USD/mt
 *
 * NOTE the payload tag and the STORED `source` differ by design and always
 * have ('ec' stores as 'ec-agrifood'); the tag selects a puller, the stored
 * value names a provenance.
 */
export interface MarketPricesPullPayload {
    source?: 'ec' | 'av' | 'barchart' | 'listings' | 'oil-bulletin' | 'world-bank';
}

/**
 * Market-news trends — daily aggregation of free agricultural RSS/Atom feeds
 * into the GLOBAL MarketNewsItem cache (no tenantId, like MarketPriceSeries).
 * `feedSlug` scopes the run to one configured feed; omit to pull every feed.
 */
export interface MarketNewsPullPayload {
    feedSlug?: string;
}

/**
 * News-derived calendar events (calendar roadmap PR 3) — daily extraction
 * of subsidy/regulation dates from GLOBAL policy-category MarketNewsItem
 * headlines via Claude Haiku, written as PROPOSED `NewsDerivedEvent` rows.
 * `lookbackHours` overrides the default rolling window (see
 * `src/app-layer/jobs/news-event-extraction.ts` for why this is a window,
 * not a persisted cursor) — mainly for manual/backfill runs.
 */
export interface NewsEventExtractionPayload {
    lookbackHours?: number;
}

/**
 * WEEKLY extraction of government SUPPORT SCHEMES (ДФЗ / МЗХ / EC measures a
 * farm applies for) from the same policy-category news slice, written as
 * PROPOSED `SupportScheme` rows.
 *
 * Weekly rather than daily because an application window is announced weeks or
 * months ahead — the subject does not change between Tuesday and Wednesday,
 * and the daily news-event job already covers the date-points that do.
 * `lookbackHours` overrides the rolling window, mainly for backfill runs.
 */
export interface SupportSchemeExtractionPayload {
    lookbackHours?: number;
}

/**
 * Spatial-upload abuse hardening — off-thread parcel-boundary import.
 *
 * The HTTP layer stages the uploaded shapefile/KML/GeoJSON to storage
 * (domain `spatial`, after the per-format byte cap), records a
 * FileRecord, and enqueues this job. The worker streams the bytes back,
 * parses them under a 30s wall-clock budget OFF the request thread,
 * enforces the parcel-complexity caps, validates every geometry's
 * topology (`ST_IsValid`) pre-persist, and only then replaces the
 * location's parcels. A hostile 200 MB shapefile or a million-vertex
 * polygon can therefore never pin the Next.js runtime.
 *
 * Payload is JSON-serialisable (no Buffers) — the bytes live in storage
 * at `stagingPathKey`; the worker reads them back.
 */
export interface SpatialImportJobPayload {
    /** Tenant whose location is being imported into. Required for isolation. */
    tenantId: string;
    /** Member who uploaded — actor attribution + write-permission gate. */
    initiatedByUserId: string;
    /** Target Location to replace parcels on. */
    locationId: string;
    /** Storage key of the staged upload (under `spatial`). */
    stagingPathKey: string;
    /** FileRecord.id of the staged upload — stamped onto Location.spatialFileId. */
    stagingFileRecordId: string;
    /** Original filename — drives parser format detection + the audit message. */
    filename: string;
    /** Upload MIME type, when the browser supplied one. */
    mimeType?: string;
    /** Default crop stamped on every imported parcel (#7); omitted = "mixed". */
    cropType?: string;
    /** Stop before a field of the block is marked as missing, and ask (#3973). */
    askAboutMissing?: boolean;
    /** Upstream request id for log correlation. */
    requestId?: string;
}

/**
 * RAG (feat/ai-rag) — embed KnowledgeChunk rows that have a NULL
 * embedding. Scoped to one tenant when `tenantId` is set; the GLOBAL
 * catalog (tenantId NULL) is embedded by the ingestion script directly
 * (which runs under the superuser bypass). `batchSize` bounds both the
 * findMany `take` and the per-call embed batch.
 */
export interface EmbedChunksPayload {
    tenantId?: string;
    /** Max chunks to embed per run (bounded findMany take). Default 128. */
    batchSize?: number;
}

/**
 * embed-chunks-sweep — embed what the event-triggered `embed-chunks` runs left
 * behind (a failed or refused run, or every farm chunk after a model switch).
 */
export interface EmbedChunksSweepPayload {
    /** No arguments: the farms are read from their chunks. */
    _?: never;
}

/**
 * KB agronomy structure PR — keep `KnowledgeChunk` in sync with a
 * `KnowledgeArticle`'s publish lifecycle. Enqueued by `publishArticle` /
 * `archiveArticle` / `unarchiveArticle` (never scheduled — purely
 * event-triggered, same shape as `soil-fetch` (and the retired `classify-photo`)). The
 * executor re-reads the article's CURRENT state: PUBLISHED with content →
 * paragraph-chunk + replace; anything else → remove the article's chunks
 * (archive must make its SOP stop being retrievable). See
 * `jobs/reindex-knowledge-article.ts`.
 */
export interface ReindexKnowledgeArticlePayload {
    tenantId: string;
    articleId: string;
}

/**
 * БАБХ farm-record — regenerate a location's current-season ДНЕВНИК into its
 * Farm-records register when a field task auto-resolves. Enqueued
 * fire-and-forget (jobId `farm-record:<taskId>` for dedup); the worker
 * resolves the task's location, generates the diary (season start → now),
 * and persists it as a FileRecord (domain 'reports'). Fail-open — a failed
 * generation never affects task completion.
 */
export interface FarmRecordPdfPayload {
    tenantId: string;
    taskId: string;
}

/**
 * Exchange EXPIRED sweep — flip ACTIVE listings past their `expiresAt` to
 * EXPIRED. System-wide (Exchange tables are global, no tenant axis).
 */
/**
 * channel-cards — P9.4's daily card generation (#2938).
 *
 * No arguments: the run derives its own day in `Europe/Sofia` and ranges over
 * every non-archived channel. A `dayKey` on the payload was considered and
 * left off — it would let a caller re-target an old day, and the unique index
 * means the second write for that day is a no-op anyway, so the parameter
 * would only create a way to be confused about which day a run was for.
 */
export interface ChannelCardsPayload {
    /** Reserved: no field is read today. */
    readonly _?: never;
}

/**
 * channel-digest — P9.7's opt-in 07:15 recap (#2941).
 *
 * Tenantless, like its P9 siblings: a channel has no farm, so `job-scope-audit`
 * records it as person-scoped rather than as a job that forgot a `tenantId`.
 */
export interface ChannelDigestPayload {
    /** No arguments — the population and the clock are both read by the job. */
    _?: never;
}

/**
 * zarnoborsa-pull — reads the Playwright container's handoff file (#3081).
 *
 * Tenantless: `MarketPriceSeries` is a global price catalogue with no
 * `tenantId`, so `job-scope-audit` records it as platform-scoped rather than
 * as a job that forgot one.
 */
/**
 * mzh-prices-pull — МЗХ's weekly «Оперативен анализ» purchase prices (#3136).
 *
 * Tenantless, like its ZarnoBorsa sibling: `MarketPriceSeries` is a global
 * catalogue with no `tenantId`, so `job-scope-audit` records it as
 * platform-scoped rather than as a job that forgot one.
 */
export interface MzhPricesPullPayload {
    /** No arguments — the bulletin to read and the clock are the job's own. */
    _?: never;
}

/**
 * source-document-watch — hash the documents the agro calendar cites and flag
 * one that changed (#3146, first slice of the server half of agrent-ios#639).
 *
 * Tenantless like its МЗХ sibling: `SourceDocumentWatch` is a global registry
 * of external publications with no `tenantId`, so `job-scope-audit` records
 * it as platform-scoped rather than as a job that forgot one.
 */
export interface SourceDocumentWatchPayload {
    /** No arguments — the citation list and the clock are the job's own. */
    _?: never;
}

/**
 * farm-sector-figures — refresh the yearly counts of Bulgarian farmers from
 * МЗХ's documents (owner, 2026-12-29). Tenantless like its neighbours: a
 * published count is one fact for every farm.
 */
export interface FarmSectorFiguresPayload {
    /** No arguments — the documents and the clock are the job's own. */
    _?: never;
}

/**
 * source-document-discovery — find NEW documents on МЗХ's listing pages and
 * email the owner (#3146, second slice of the server half of agrent-ios#639).
 * Tenantless like its sibling: a publication has no farm.
 */
export interface SourceDocumentDiscoveryPayload {
    /** No arguments — the listings and the clock are the job's own. */
    _?: never;
}

export interface ZarnoBorsaPullPayload {
    /** No arguments — the path and the clock are the job's own. */
    _?: never;
}

export interface ExchangeExpirySweepPayload {
    /** Optional cap on rows flipped per run. */
    batchSize?: number;
}

/**
 * mail-canary — prove the mail SEND path still works (P3.10).
 *
 * Platform-level and tenant-agnostic: it sends one message to an operator
 * address, so there is no farm it belongs to. See the job docblock for what
 * it proves (the provider accepted a message) and what it deliberately does
 * NOT prove (delivery — nothing reads an inbox).
 */
export interface MailCanaryPayload {
    /** Override the recipient. Omitted in the schedule; set for a manual run. */
    to?: string;
}

/**
 * unverified-account-sweep — delete accounts that never verified their email.
 *
 * Identity-level and therefore system-wide: an unverified account has no farm,
 * which is precisely why `data-lifecycle.ts` (explicitly tenant-scoped) is not
 * its home. DESTRUCTIVE — see the job's docblock for why membership is part of
 * the predicate rather than a filter applied afterwards.
 */
export interface UnverifiedAccountSweepPayload {
    /** Optional cap on accounts deleted per run. */
    batchSize?: number;
}

/**
 * soil-fetch — populate modelled soil (SoilGrids) for a batch of parcels.
 * Enqueued on parcel import / create / geometry edit; runs on the dedicated
 * soil queue with a 5/min Worker limiter (SoilGrids fair-use).
 */
export interface SoilFetchPayload {
    tenantId: string;
    /** The user whose membership authorises the tenant-scoped writes. */
    initiatedByUserId: string;
    /** Parcels to (re)fetch soil for. */
    parcelIds: string[];
    requestId?: string;
}

/**
 * КАИС cadastre OpenData import (feat/cadastre-opendata-import).
 *
 * Enqueued by `stageLocationCadastreImport` from a list of cadastral
 * identifiers (ЕКАТТЕ.масив.номер). The worker groups by ЕКАТТЕ, fetches each
 * settlement's land-parcels archive from КАИС OpenData (cache-first via the
 * global `CadastreArchive` row), parses the shapefile ZIP, selects the features
 * whose identifier matches a requested id, strips owner-ish attributes, and
 * appends them to the location via `ParcelRepository.addParcelsForLocation`
 * (КС2005 metres → PostGIS reprojection via Part A's probe). Not-found
 * identifiers are reported in the job result.
 *
 * Payload is JSON-serialisable — the archive bytes live in storage, never here.
 */
export interface CadastreImportJobPayload {
    /** Tenant whose location is imported into. Required for isolation. */
    tenantId: string;
    /** Member who requested the import — actor attribution + write gate. */
    initiatedByUserId: string;
    /** Target Location to append parcels to. */
    locationId: string;
    /** Cadastral identifiers to import (validated, normalized). */
    identifiers: string[];
    /** Upstream request id for log correlation. */
    requestId?: string;
}

/**
 * Cadastre lookup index (#3307) — parse ONE settlement's КАИС «поземлени имоти»
 * archive into the global `CadastreLookupParcel` index, so the lookup by
 * identifier answers from indexed rows instead of a shapefile.
 *
 * Queued by the lookup with BullMQ `deduplication` keyed by the ЕКАТТЕ
 * (`cadastreLookupIndexJobKey`), so concurrent lookups never queue two for the
 * same settlement. Deliberately NO tenantId: the index is public open data
 * shared by every tenant, like `CadastreArchive`, and the archive is fetched
 * through the import's own cache-first code.
 */
export interface CadastreLookupIndexJobPayload {
    /** 5-digit ЕКАТТЕ of the settlement to index (leading zeros kept). */
    ekatte: string;
}

/** One settlement's КАИС ownership register — global open data, so no tenantId. */
export interface CadastreOwnersFetchPayload {
    /** 5-digit ЕКАТТЕ (leading zeros kept). */
    ekatte: string;
}

/**
 * КАИС OpenData folder map (#3333) — walk the portal's directory tree, paced,
 * and record where each settlement's folder is (`CadastreSettlementFolder`),
 * so a lookup or import reads one folder instead of walking. Queued on demand
 * with a fixed deduplication id (`FOLDER_MAP_JOB_KEY`); no tenant, no input.
 */
export interface CadastreFolderMapPayload {
    _?: never;
}

export interface JobPayloadMap {
    'health-check': HealthCheckPayload;
    'embed-chunks': EmbedChunksPayload;
    'embed-chunks-sweep': EmbedChunksSweepPayload;
    'reindex-knowledge-article': ReindexKnowledgeArticlePayload;
    'daily-evidence-expiry': DailyEvidenceExpiryPayload;
    'process-outbox': ProcessOutboxPayload;
    'push-send': PushSendPayload;
    'person-push-send': PersonPushSendPayload;
    'person-push-summary': PersonPushSummaryPayload;
    'channel-push-trailing': ChannelPushTrailingPayload;
    'push-summary': PushSummaryPayload;
    'zero-success-route-check': ZeroSuccessRouteCheckPayload;
    'data-lifecycle': DataLifecyclePayload;
    'retention-sweep': RetentionSweepPayload;
    'promotion-lead-retention': PromotionLeadRetentionPayload;
    'insurance-lead-retention': InsuranceLeadRetentionPayload;
    'referral-lead-retention': ReferralLeadRetentionPayload;
    'deadline-monitor': DeadlineMonitorPayload;
    'evidence-expiry-monitor': EvidenceExpiryMonitorPayload;
    'evidence-stale-review-sweep': EvidenceStaleReviewSweepPayload;
    'notification-dispatch': NotificationDispatchPayload;
    'statement-dispatch': StatementDispatchPayload;
    'notice-outcome-dispatch': NoticeOutcomeDispatchPayload;
    'notice-score': NoticeScorePayload;
    'worked-parcel-derivation': WorkedParcelDerivationPayload;
    'machine-area-alert': MachineAreaAlertPayload;
    'machine-position-sweep': MachinePositionSweepPayload;
    'channel-auto-hide': ChannelAutoHidePayload;
    'memory-extract': MemoryExtractPayload;
    'account-erasure-sweep': AccountErasureSweepPayload;
    'farm-erasure-sweep': FarmErasureSweepPayload;
    'farm-media-retention': FarmMediaRetentionPayload;
    'deletion-ledger': DeletionLedgerPayload;
    'usage-event-retention': UsageEventRetentionPayload;
    'personal-data-retention': PersonalDataRetentionPayload;
    'dsa-record-retention': DsaRecordRetentionPayload;
    'dsa-recipient-count': DsaRecipientCountPayload;
    'document-retention-sweep': DocumentRetentionSweepPayload;
    'document-drive-copy-sweep': DocumentDriveCopySweepPayload;
    'notice-triage-alert': NoticeTriageAlertPayload;
    'referral-lead-alert': ReferralLeadAlertPayload;
    'launch-rollback-guard': LaunchRollbackGuardPayload;
    'epord-reminder': EpordReminderPayload;
    'sync-pull': SyncPullPayload;
    'compliance-snapshot': ComplianceSnapshotPayload;
    'key-rotation': KeyRotationPayload;
    'tenant-dek-rotation': TenantDekRotationPayload;
    'evidence-import': EvidenceImportPayload;
    'task-due-notification': TaskDueNotificationPayload;
    'sharepoint-delta-sync': SharePointDeltaSyncPayload;
    'sharepoint-delta-sync-dispatch': SharePointDeltaSyncDispatchPayload;
    'lease-expiry-sweep': LeaseExpirySweepPayload;
    'art70-reminder': Art70ReminderPayload;
    'law-reminder': LawReminderPayload;
    'expiry-reminder': ExpiryReminderPayload;
    'contract-delivery-window-sweep': ContractDeliveryWindowSweepPayload;
    'reconcile-inventory-ledgers': ReconcileInventoryLedgersPayload;
    'weather-pull': WeatherPullPayload;
    'sentinel-ndvi-sync': SentinelNdviSyncPayload;
    'dem-tile-sync': DemTileSyncPayload;
    'landscape-feature-scan': LandscapeFeatureScanPayload;
    'spatial-import': SpatialImportJobPayload;
    'cadastre-import': CadastreImportJobPayload;
    'cadastre-lookup-index': CadastreLookupIndexJobPayload;
    'cadastre-owners-fetch': CadastreOwnersFetchPayload;
    'cadastre-folder-map': CadastreFolderMapPayload;
    'farm-record-pdf': FarmRecordPdfPayload;
    'channel-cards': ChannelCardsPayload;
    'channel-digest': ChannelDigestPayload;
    'zarnoborsa-pull': ZarnoBorsaPullPayload;
    'mzh-prices-pull': MzhPricesPullPayload;
    'source-document-watch': SourceDocumentWatchPayload;
    'source-document-discovery': SourceDocumentDiscoveryPayload;
    'farm-sector-figures': FarmSectorFiguresPayload;
    'exchange-expiry-sweep': ExchangeExpirySweepPayload;
    'unverified-account-sweep': UnverifiedAccountSweepPayload;
    'mail-canary': MailCanaryPayload;
    'soil-fetch': SoilFetchPayload;
    'market-prices-pull': MarketPricesPullPayload;
    // Intraday Barchart-only pull (delayed MATIF futures). Same payload shape;
    // the executor forces source='barchart'. Scheduled every ~20 min on
    // weekdays ONLY when BARCHART_API_KEY is set (see schedules.ts).
    'market-prices-barchart': MarketPricesPullPayload;
    'market-news-pull': MarketNewsPullPayload;
    // Calendar roadmap PR 3 — daily AI extraction of subsidy/regulation
    // dates from the global policy-news cache. Scheduled ONLY when
    // ANTHROPIC_API_KEY is set (see schedules.ts).
    'news-event-extraction': NewsEventExtractionPayload;
    'support-scheme-extraction': SupportSchemeExtractionPayload;
}

/** Union of all valid job names */
export type JobName = keyof JobPayloadMap;

/** Extract the payload type for a given job name */
export type JobPayload<T extends JobName> = JobPayloadMap[T];

// ─── Default Queue Options ───

/** Default retry/backoff settings per job */
export const JOB_DEFAULTS: Record<JobName, {
    attempts: number;
    backoff: { type: 'exponential' | 'fixed'; delay: number };
    removeOnComplete: number | boolean;
    removeOnFail: number | boolean;
}> = {
    'health-check': {
        attempts: 1,
        backoff: { type: 'fixed', delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'embed-chunks': {
        // Embedding is idempotent (only NULL-embedding rows are picked
        // up; a re-run re-embeds whatever's still NULL). One retry on a
        // transient AI/DB blip; `embed-chunks-sweep` catches any remainder.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'embed-chunks-sweep': {
        // Hourly, so the next run IS the retry; an immediate one would only
        // ask a struggling embedder again.
        attempts: 1,
        backoff: { type: 'fixed', delay: 60_000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'reindex-knowledge-article': {
        // Idempotent (delete-then-insert / delete-only), so a retry on a
        // transient DB blip is safe. Re-publishing (or re-archiving) the
        // same article re-enqueues anyway, so a lost job is self-healing
        // on the next lifecycle transition — modest retry budget.
        attempts: 2,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'daily-evidence-expiry': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'push-summary': {
        // ONE attempt. A retry is the wrong shape for this job: it fires at a
        // fixed moment and its whole content is "what you missed overnight",
        // so a retry five seconds later sends the same summary again, and a
        // retry an hour later sends a summary about a window that closed an
        // hour ago. If it fails, the in-app rows are still there and the bell
        // still shows them — which is the fallback the whole design rests on.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'push-send': {
        // Three attempts with a short exponential backoff. A push is worth
        // retrying — a transient 503 from a push service or Apple is common —
        // but it is worth retrying SOON or not at all: a notification about a
        // task assignment that arrives twenty minutes late has been overtaken
        // by the person opening the app.
        //
        // Both transports are idempotent against a duplicate in the way that
        // matters: `collapseKey` is the Web Push `tag` and the APNs
        // `apns-collapse-id`, so a retry that re-sends a notification the
        // device already has REPLACES it rather than stacking a second banner.
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        // Kept shallower than the sweeps: these are high-frequency and
        // individually uninteresting once delivered. Failures are kept longer
        // than successes, because a failed push is the only record that
        // somebody was not told something.
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'person-push-send': {
        // IDENTICAL to `push-send` above, deliberately, and restated rather
        // than shared: a push is worth retrying SOON or not at all, and both
        // transports are idempotent against a duplicate because `collapseKey`
        // is the Web Push `tag` and the APNs `apns-collapse-id`, so a retry
        // REPLACES the banner rather than stacking a second one.
        //
        // The one thing that differs is what a failure costs. A farm
        // notification that never pushes still sits in the bell, which
        // `push-send`'s own comment calls "the fallback the whole design rests
        // on". A tenantless event writes NO `Notification` row — the column is
        // NOT NULL — so there is no bell to fall back to and the only other
        // signal is the live SSE frame, which a closed app never received.
        // That argues for retrying, not for retrying differently, which is why
        // the numbers match.
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'channel-push-trailing': {
        // THREE attempts. The run reads the window's held set, acts, and only
        // then clears it, and an unreadable set throws, so a retry finds the
        // same posts. A retry does not send twice: a send that succeeded
        // writes a sent marker, which the retry checks first; and a night run
        // writes rows only for posts that have none.
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'person-push-summary': {
        // ONE attempt, and for `statement-dispatch`'s reason rather than
        // `person-push-send`'s: a retry would RE-SEND. The job stamps
        // `deliveredAt` only after a send resolves, so a failed run leaves
        // every row undelivered and the person's NEXT summary picks them up —
        // which is a retry at the right granularity, per ROW rather than per
        // run.
        //
        // That also means the queue is `deliveredAt IS NULL` and not this
        // job's own retry count, so a night whose Redis job was lost is
        // recovered by the following night rather than stranded. The cost is
        // latency, not loss.
        attempts: 1,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'mzh-prices-pull': {
        /*
         * ONE attempt, and NOT for its sibling's reason.
         *
         * `zarnoborsa-pull` uses 1 because a retry re-reads the same handoff
         * file and reaches the same verdict. Here a retry would re-DOWNLOAD a
         * ~350 KB PDF from a government site and re-run a subprocess over it,
         * so a transient failure is better served by the next scheduled run
         * than by hammering МЗХ three times in a minute. The upsert is keyed
         * on the table's own date, so a later run stores the same figures
         * rather than duplicating them — which is what makes the next run a
         * real retry rather than a hope.
         */
        attempts: 1,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'source-document-watch': {
        /*
         * ONE attempt, for the third distinct reason on this list.
         *
         * Its МЗХ sibling uses 1 because a retry re-downloads a PDF;
         * `zarnoborsa-pull` because a retry is a no-op dressed as recovery.
         * Here a retry would re-download THIRTEEN documents from two
         * publishers, and the job is already built so a single unreachable
         * document is a recorded `failures[]` entry rather than a thrown
         * run — so the only way the run itself fails is something a retry in
         * the same minute will not fix. The next daily run is the retry, and
         * it is a real one: the comparison is against a stored hash, so a
         * day's gap costs a day of detection latency and nothing else.
         */
        attempts: 1,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'farm-sector-figures': {
        // ONE attempt: a retry reads the same documents, and could send the
        // same email twice. Next week's run is the retry.
        attempts: 1,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'source-document-discovery': {
        /*
         * ONE attempt, as its sibling: a retry in the same minute re-reads the
         * same pages, and a failed send already leaves every row unstamped, so
         * the next daily run IS the retry — and announces them then.
         */
        attempts: 1,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'zarnoborsa-pull': {
        /*
         * ONE attempt. A retry would re-read the same file and reach the same
         * verdict, because the file is the input — so retrying buys nothing
         * and the next scheduled run is the real retry.
         *
         * That is a different reason from its neighbours: `statement-dispatch`
         * uses 1 because a retry would re-SEND and `notice-score` because a
         * retry would re-SPEND, while here a retry is simply a no-op dressed
         * as recovery.
         */
        attempts: 1,
        // Required by the contract even at one attempt, where it can never be
        // consulted. Declared rather than omitted because the guard checks the
        // SHAPE of every entry, and an entry missing a field is how a real
        // omission would hide among deliberate ones.
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'channel-digest': {
        /*
         * MORE than one attempt, and the reason is the COLLAPSE KEY rather
         * than an index. `channelDigestSentOn` is stamped AFTER the enqueue,
         * so a process that dies between the two re-enqueues that person on
         * retry — and `collapseKey: channel-digest-<day>` means the second
         * banner REPLACES the first rather than stacking. So the worst a
         * retry can do is redeliver the same notification once, which is
         * bounded, while NOT retrying leaves the rest of the population
         * unsent for the day with no later chance inside the window.
         *
         * That is the opposite of `statement-dispatch` (1 attempt, because a
         * retry would re-SEND an Art 17 letter that has no collapse key) and
         * of `notice-score` (1, because a retry would re-SPEND the AI budget).
         */
        attempts: 3,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'channel-cards': {
        // MORE than one attempt, unlike its P5 neighbours, and the index is
        // why: `statement-dispatch` uses 1 because a retry would re-SEND and
        // `notice-score` because a retry would re-SPEND, while here
        // `@@unique([channelId, cardKind, cardDay])` with
        // `skipDuplicates: true` means a retry re-inserts NOTHING. So a
        // transient database or feed error is worth retrying rather than
        // losing a day's cards.
        attempts: 3,
        backoff: { type: 'exponential', delay: 30000 },
        // Daily, so the tail is a month of history either way.
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'process-outbox': {
        // One attempt. A failed sweep is retried by the NEXT tick five minutes
        // later, which is sooner than any backoff would schedule it and cannot
        // stack retries on top of a sweep that is already running again.
        attempts: 1,
        backoff: { type: 'exponential', delay: 5000 },
        // 288 runs a day — keep the tail short so history stays readable.
        removeOnComplete: 50,
        removeOnFail: 200,
    },
    'zero-success-route-check': {
        // One attempt. The window is ROLLING, so a failed run is not lost
        // work — tomorrow's run re-derives the same 24h of counters. A
        // retry would only re-emit the identical warning an hour later.
        attempts: 1,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 50,
        removeOnFail: 200,
    },
    'data-lifecycle': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'task-due-notification': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'sharepoint-delta-sync': {
        // One retry on a transient Graph/storage blip; delta tokens make a
        // re-run idempotent (already-imported eTags are skipped).
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'sharepoint-delta-sync-dispatch': {
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 50,
        removeOnFail: 200,
    },
    'lease-expiry-sweep': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'art70-reminder': {
        // The dedupeKey means a re-run tells nobody twice.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'law-reminder': {
        // The dedupeKey means a re-run tells nobody twice.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'expiry-reminder': {
        // The dedupeKey means a re-run tells nobody twice.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'contract-delivery-window-sweep': {
        // Notification sweep; one retry on a transient DB blip.
        // Idempotent — the dedupeKey means a re-run sends nothing twice.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'reconcile-inventory-ledgers': {
        // Read-only integrity sweep; one retry on a transient DB blip.
        // Fully idempotent (re-running re-verifies, never mutates).
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'dem-tile-sync': {
        // Idempotent: a tile is written once and then counted as held, so a
        // retry re-fetches only what the failed run did not finish. A tile
        // host blip is the likely failure, hence a long backoff.
        attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'landscape-feature-scan': {
        // Idempotent: a parcel already scanned for its outline is skipped, and
        // a rescan replaces only SUGGESTED rows. One retry for a tile-host blip.
        attempts: 2,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'sentinel-ndvi-sync': {
        // Idempotent: months already stored are skipped and each month is an
        // upsert. One retry for an archive blip.
        attempts: 2,
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'weather-pull': {
        // Daily Open-Meteo pull + signal eval. One retry on a transient
        // network/DB blip; the WeatherObservation upsert + AgroSignal
        // unique-claim make a re-run fully idempotent.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'market-prices-pull': {
        // Weekly/daily market-price pull. One retry on a transient network/DB
        // blip; the Series/Point upserts are keyed on their natural unique
        // constraints so a re-run is fully idempotent.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'market-prices-barchart': {
        // Intraday Barchart pull (every ~20 min). One quick retry on a blip;
        // upserts are idempotent on (seriesId, date) so a same-day re-run just
        // refreshes today's point. Keep history light — it fires often.
        attempts: 2,
        backoff: { type: 'fixed', delay: 5000 },
        removeOnComplete: 20,
        removeOnFail: 50,
    },
    'market-news-pull': {
        // Daily agri-news aggregation. One retry on a transient network/DB blip;
        // items upsert on their natural `guidHash` unique key so a re-run is
        // fully idempotent.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'news-event-extraction': {
        // Daily AI extraction over the policy-news slice. One retry on a
        // transient network/DB/Anthropic blip; writes claim via
        // createMany({ skipDuplicates }) on the (sourceNewsItemId, kind)
        // unique key, so a re-run is fully idempotent.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'support-scheme-extraction': {
        // WEEKLY AI extraction over the same policy-news slice. Same retry
        // posture: writes claim via createMany({ skipDuplicates }) on the
        // (sourceNewsItemId, measureCode) unique key, so a re-run is fully
        // idempotent. JOB_DEFAULTS is exhaustive over JobName — omitting this
        // entry does not "default", it fails to compile, which is exactly the
        // trap calendar-deadlines fell into and left unreachable dead code.
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 50,
        removeOnFail: 100,
    },
    'retention-sweep': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // Same shape as retention-sweep: idempotent, so a retry is safe — expiry
    // only touches rows still live and purge only rows already past the grace.
    'promotion-lead-retention': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // Idempotent: a second pass deletes nothing the first did not.
    'insurance-lead-retention': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // Idempotent, as its sibling.
    'referral-lead-retention': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'deadline-monitor': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'evidence-expiry-monitor': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'evidence-stale-review-sweep': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'notification-dispatch': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // P5.4b — ONE attempt, deliberately, which is the opposite of every
    // other entry here.
    //
    // The job sends email and stamps `deliveredAt` only after a send
    // resolves, so a retry of the RUN would re-send every statement that
    // already went out in the failed batch. A per-row failure is already
    // handled inside the job: it is caught, counted as skipped, and the row
    // stays undelivered for the next scheduled run — which is a retry with
    // the right granularity.
    // P5.8 — ONE attempt. A retry would re-send the alert mail: the stamp
    // happens only after the send resolves, so a run that failed mid-way has
    // sent nothing and the next scheduled run is the retry. `attempts: 2`
    // would mean two messages to the one mailbox that has to stay readable
    // during an incident.
    // P10.5 §1b — ONE attempt, `notice-triage-alert`'s reason: a retry would
    // re-mail staff, and the stamp only follows a send that resolved, so the
    // next scheduled run is the retry.
    // #3654 — idempotent by `Notification.dedupeKey`, so a retry re-sends
    // nothing already written; three attempts ride out a transient DB error.
    'epord-reminder': {
        attempts: 3,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'referral-lead-alert': {
        attempts: 1,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'launch-rollback-guard': {
        // One attempt: a retry re-reads the same breach, which the next
        // minute's run does anyway with the streak intact.
        attempts: 1,
        // Inert — `attempts: 1` leaves nothing to delay.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'notice-triage-alert': {
        attempts: 1,
        // Inert — `attempts: 1` leaves nothing to delay.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // P5.6b — ONE attempt. A retry would re-attempt accounts the run already
    // erased; `pseudonymisedAt` makes that a no-op rather than damage, but the
    // queue IS the absence of that marker, so the next DAILY run is the retry
    // and it has the right granularity.
    'account-erasure-sweep': {
        attempts: 1,
        // Inert — the type requires it and `attempts: 1` leaves nothing to
        // delay.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // ONE attempt, as above: the queue is the absence of `Tenant.erasedAt`, and
    // tomorrow's run continues where this one stopped.
    'farm-erasure-sweep': {
        attempts: 1,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // ONE attempt: what a run leaves unsent is taken by the next, a minute on.
    'deletion-ledger': {
        attempts: 1,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // ONE attempt: whatever a run leaves is selected again tomorrow.
    'farm-media-retention': {
        attempts: 1,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // #493 — ONE attempt, for the reason its neighbours give and one of its
    // own: the sweep is a bulk DELETE, so a re-run after a partial failure
    // would re-scan rows already gone and the only cost of not retrying is a
    // day of extra retention. The queue IS `receivedAt < cutoff`, so tomorrow's
    // run is the retry, and the per-run chunk cap is what keeps the backlog
    // case bounded rather than a retry policy.
    // Idempotent: the queue is "older than the window", and each record is
    // deleted in one transaction, so a retry repeats nothing.
    'dsa-record-retention': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // Idempotent (a month with a row is skipped), so a retry is safe.
    'dsa-recipient-count': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // ONE attempt: a re-run is tomorrow's run, and every kind is bounded.
    'personal-data-retention': {
        attempts: 1,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'usage-event-retention': {
        attempts: 1,
        // Inert — `attempts: 1` leaves nothing to delay.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // #2495 step 4 — ONE attempt, and here the retry MUST live per-row rather
    // than per-run. A re-run would re-copy every document that already
    // succeeded in the failed batch, and Drive is happy to hold two files with
    // the same name, so nothing downstream would notice the duplicate. The
    // queue IS `driveState = PENDING`, so the next two-minute run is the retry
    // — and `driveFileId` is what makes even that idempotent.
    //
    // Same reasoning as `statement-dispatch`, which uses 1 because a retry
    // would re-SEND. The sibling below uses 1 because a retry would re-PURGE.
    // Three jobs, one shape, three different things that must not happen twice.
    'document-drive-copy-sweep': {
        attempts: 1,
        // Inert — `attempts: 1` leaves nothing to delay.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // #2495 step 5 — ONE attempt, and the reason is the retention register
    // rather than cost. A retry would re-attempt documents the run already
    // purged; `purgedAt` makes that a no-op rather than damage, but the queue
    // IS the absence of that marker, so the next DAILY run is the retry and it
    // has exactly the right granularity — `expiresOn` is a day key, so nothing
    // becomes due between two points on one day.
    //
    // It also keeps the deferral count honest: a retried run would report
    // `deferredForDriveCopy` twice for the same documents, and that number is
    // the only signal that something is stuck past its retention.
    'document-retention-sweep': {
        attempts: 1,
        // Inert — the type requires it and `attempts: 1` leaves nothing to
        // delay.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // P5.5b — ONE attempt, for a different reason from its neighbour below.
    // `statement-dispatch` uses 1 because a retry would RE-SEND; this uses 1
    // because a retry would re-SPEND. Each scored notice costs platform AI
    // budget, and the queue is "notices with no score row", so the next
    // scheduled run picks up anything this one missed at no extra cost.
    // #2671 — ONE attempt, and for `notice-score`'s reason rather than
    // `statement-dispatch`'s: a retry would re-SPEND. Each conversation costs
    // the FARM's AI budget, and the queue is "conversations with no
    // extractedAt", so the next scheduled run picks up anything this one
    // missed at no extra cost.
    'memory-extract': {
        attempts: 1,
        // INERT — the type requires it and `attempts: 1` leaves nothing to
        // delay. Values copied from the neighbours rather than chosen.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'channel-auto-hide': {
        // `attempts: 1`, and for a THIRD reason distinct from its two
        // neighbours. `statement-dispatch` uses 1 because a retry would
        // re-SEND; `notice-score` because a retry would re-SPEND an AI budget.
        // Here a retry would re-HIDE: the run is not idempotent across a
        // partial failure in the way those are, because each post's hide and
        // action commit individually — so a whole-run retry would walk posts
        // that already succeeded. They are skipped by the already-hidden
        // check, which makes a retry harmless rather than correct, and the
        // honest retry granularity is the next scheduled run ten minutes
        // later. Per-post failures are tolerated and counted inside the run.
        attempts: 1,
        // INERT — the type requires it and `attempts: 1` leaves nothing to
        // delay. Values copied from the neighbours rather than chosen.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'machine-area-alert': {
        /*
         * `attempts: 1`. A retry is NOT harmless here, which is the
         * difference from the derivation next door: the push is enqueued
         * inside the per-asset loop, so an attempt that failed AFTER
         * enqueueing some pushes would, on retry, re-evaluate the machines it
         * already alerted. The stored verdict absorbs most of that — a second
         * run sees `outside` already true and sends nothing — but the window
         * between the enqueue and the state write is real, and a duplicate
         * "your machine left" is the kind of alert people turn off.
         */
        attempts: 1,
        // INERT at one attempt — copied from the neighbours, not chosen.
        backoff: { type: 'exponential', delay: 30000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'machine-position-sweep': {
        /*
         * `attempts: 1`, which #2948 §2 specifies in the `statement-dispatch`
         * shape. A retry would in fact be harmless — deleting rows already
         * gone is a no-op, unlike a re-SEND or a re-SPEND — but a destructive
         * job is the one place to prefer the operator's next scheduled run
         * over an automatic repeat: whatever made one attempt fail is worth a
         * human reading the log before it runs again.
         */
        attempts: 1,
        // INERT at one attempt — copied from the neighbours, not chosen.
        backoff: { type: 'exponential', delay: 30000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'worked-parcel-derivation': {
        /*
         * RETRIES ARE SAFE HERE, which is the opposite of the two jobs either
         * side of it. `statement-dispatch` uses `attempts: 1` because a retry
         * re-SENDS and `notice-score` because a retry re-SPENDS an AI budget.
         * This job writes through unique indexes — `(assetId, parcelId, date)`
         * and `(assetId, date)` — so a second attempt UPDATES the same rows
         * and cannot double-count minutes. A transient failure (a PostGIS
         * error on one geometry, a pool timeout) is then worth retrying rather
         * than leaving a day underived until tomorrow.
         */
        attempts: 3,
        backoff: { type: 'exponential', delay: 30000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'notice-score': {
        attempts: 1,
        // INERT — the type requires it and `attempts: 1` leaves nothing to
        // delay. Values copied from the neighbours rather than chosen.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    // One attempt for the reason below: a retried RUN would re-send. The retry
    // is per row, on `outcomeAttempts`.
    'notice-outcome-dispatch': {
        attempts: 1,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'statement-dispatch': {
        attempts: 1,
        // INERT, and present only because the type requires it. With
        // `attempts: 1` there is no second try for it to delay, so the values
        // are the neighbours' rather than a considered choice — stated so the
        // next reader does not infer a retry policy that cannot fire.
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'sync-pull': {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100, // Important for dedupe: allow same id after completion
        removeOnFail: 500,
    },
    'compliance-snapshot': {
        attempts: 2,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
    'key-rotation': {
        // Do NOT auto-retry: a partial rotation needs operator review.
        // The job is idempotent, so the operator can re-enqueue after
        // investigating; we'd rather they see "this one failed" in the
        // completed-with-errors state than have the queue silently
        // retry and potentially compound the problem.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'tenant-dek-rotation': {
        // Same posture as key-rotation: a partial sweep means
        // `Tenant.previousEncryptedDek` is still populated and reads
        // continue working via the dual-DEK fallback. The operator
        // re-enqueues manually after investigating any failure;
        // silent auto-retry could compound a partial-progress bug.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'evidence-import': {
        // No auto-retry: an import that hits a safety-bound (zip-bomb,
        // path-traversal, oversize) is a hard reject — auto-retrying
        // would just hammer the same archive against the same checks.
        // The staged ZIP is deleted whatever the outcome, so a failed
        // import is uploaded again rather than re-enqueued.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 200,
        removeOnFail: 1000,
    },
    'spatial-import': {
        // No auto-retry: a parse failure, a complexity-cap breach, a
        // self-intersecting polygon, or a blown 30s parse budget is a
        // HARD reject — re-running would just burn the same CPU on the
        // same hostile file. The staged upload is deleted on failure, so a
        // failed import is uploaded again rather than re-enqueued. Keep
        // the failed job around (removeOnFail) so the GET status route
        // can surface `failedReason` to the upload modal.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 200,
        removeOnFail: 1000,
    },
    'cadastre-import': {
        // No auto-retry: a walk-budget breach, a not-found ЕКАТТЕ, or a bad
        // shapefile is a hard reject — re-running would re-walk the whole КАИС
        // tree. A transient network flake leaves the request for the operator
        // to re-trigger. Keep the failed job (removeOnFail) so the GET status
        // route can surface failedReason to the import modal. Cache reuse
        // (CadastreArchive) makes a manual re-trigger cheap regardless.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 200,
        removeOnFail: 1000,
    },
    'cadastre-lookup-index': {
        // ONE attempt, no retry here: a failed build puts the settlement in
        // the lookup's short negative cache, and the next lookup that names it
        // after that window queues a fresh job — so the retry is driven by
        // demand rather than by a backoff that would walk the КАИС portal
        // again whether or not anybody is still asking. Finished jobs are kept
        // for inspection; the ЕКАТТЕ deduplication key is released when a job
        // completes or fails, so keeping them does not block the next one.
        attempts: 1,
        // Required by the shared options type and unreachable at attempts: 1.
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'cadastre-owners-fetch': {
        // One attempt, for the lookup index's reason above: a failure is
        // remembered for ten minutes and retried by the next look.
        attempts: 1,
        backoff: { type: 'fixed', delay: 0 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'cadastre-folder-map': {
        // RETRIED, unlike its neighbour: the portal refuses a burst with 403
        // and then blocks the address for a while, so a walk cut short is
        // the expected case rather than a failure. The retry resumes — it
        // skips communes listed recently — and the long exponential backoff
        // (10 min, 20, 40, …) gives the block time to lift.
        attempts: 8,
        backoff: { type: 'exponential', delay: 10 * 60 * 1000 },
        removeOnComplete: 20,
        removeOnFail: 50,
    },
    'farm-record-pdf': {
        // Regenerating the register diary is idempotent (a fresh FileRecord),
        // so retry a transient storage/render flake a couple of times. The
        // job never throws into the completion path regardless.
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'exchange-expiry-sweep': {
        // Idempotent — the atomic prior-state predicate means a re-run only
        // flips rows still ACTIVE-past-expiry. One retry on a transient DB blip;
        // the daily cadence catches any remainder.
        attempts: 2,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 200,
    },
    'mail-canary': {
        // ONE attempt. A retry would turn a genuine outage into three
        // identical alerts, and the whole value of a canary is that its
        // failure is a signal rather than noise — the six-hourly cadence is
        // the retry, and it arrives with a fresh verdict.
        attempts: 1,
        // Required by the shared options type and unreachable at attempts: 1.
        backoff: { type: 'exponential', delay: 5000 },
        // Kept longer than the sweeps': a canary's HISTORY is the useful part.
        // "when did this last succeed" is the first question during an
        // incident, and it is unanswerable if completions are pruned at 100.
        removeOnComplete: 500,
        removeOnFail: 500,
    },
    'unverified-account-sweep': {
        // Idempotent: the predicate only ever matches accounts that are still
        // unverified, still past the grace period and still without a farm, so
        // a re-run deletes nothing a prior run already took.
        //
        // ONE attempt, unlike the other sweeps. This job DELETES identities,
        // and an automatic retry on an ambiguous failure — a timeout after the
        // statement committed, say — would re-run a destructive batch against
        // state nobody has looked at. The daily cadence is the retry, and it
        // arrives with a fresh selection.
        attempts: 1,
        // Required by the shared options type and UNREACHABLE at attempts: 1.
        // Spelled out rather than set to zero so nobody reads a 0 delay as
        // "retries immediately" and raises attempts to match it.
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 500,
    },
    'soil-fetch': {
        // Idempotent per parcel (cache-first; a re-run just refreshes from
        // cache). Retry a provider rate-limit / outage a few times with a
        // long backoff — the SoilGrids beta REST API is throttled, so give it
        // room before giving up and leaving the parcel "soil pending".
        attempts: 5,
        backoff: { type: 'exponential', delay: 30000 },
        removeOnComplete: 200,
        removeOnFail: 500,
    },
};

/** The single queue name used for all jobs (BullMQ supports named jobs within a queue) */
export const QUEUE_NAME = 'inflect-jobs';

/**
 * Dedicated queue for the soil-fetch job. Separate from the main queue so
 * its Worker can carry an independent `limiter` (5/min) matching the
 * SoilGrids beta REST fair-use budget without throttling every other job.
 */
export const SOIL_QUEUE_NAME = 'inflect-soil';

/** Job names that run on the dedicated soil queue (rate-limited Worker). */
export const SOIL_QUEUE_JOBS: ReadonlySet<JobName> = new Set(['soil-fetch']);

/**
 * Dedicated queue for push delivery — P7.4 (#1993).
 *
 * Separate from the main queue for the reason the soil queue is: its Worker
 * carries an independent limiter, so a fan-out cannot consume the main
 * worker's `max: 50 / 60s` budget and starve every other job type for the rest
 * of the minute. The jobs it would starve include `process-outbox`, which is
 * how a notification reaches email — so the failure would be "the push was
 * slow AND the email never went".
 *
 * ## Why `agrent-` while its siblings are `inflect-`
 *
 * `QUEUE_NAME` and `SOIL_QUEUE_NAME` are `inflect-jobs` and `inflect-soil`,
 * and they stay that way: a queue name is a live Redis key, so renaming one
 * orphans whatever is enqueued under the old name at the moment of the deploy.
 * That is a real migration, not a rename.
 *
 * A NEW queue has nothing to orphan, so it carries the current brand —
 * `tests/guards/no-legacy-brand.test.ts` is a ratchet, and adding a legacy
 * reference to satisfy a cosmetic symmetry would be moving it backwards. The
 * inconsistency is the honest record of when each queue was added.
 */
export const PUSH_QUEUE_NAME = 'agrent-push';

/**
 * Dedicated queue for the cadastre lookup's index job (#3307).
 *
 * One `cadastre-lookup-index` job is a walk of the КАИС OpenData directory tree
 * (about 150 sequential reads, up to ~300, each with the client's 20 s
 * timeout) plus a download — minutes, and longer when the portal is slow. On
 * the main worker those walks would hold its slots (`concurrency: 5`, shared
 * with `process-outbox`, the email path). Here their Worker's concurrency IS
 * the bound on settlement fetches running at once
 * (`CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT`), however long a walk takes: the
 * lookup's Redis claim only reports what is in flight and keeps the queue
 * short, it does not have to hold the line on its own.
 *
 * `agrent-` for the reason `PUSH_QUEUE_NAME` gives: a new queue has nothing to
 * orphan, so it carries the current brand.
 */
export const CADASTRE_LOOKUP_QUEUE_NAME = 'agrent-cadastre-lookup';

/** Job names that run on the dedicated cadastre lookup queue. */
export const CADASTRE_LOOKUP_QUEUE_JOBS: ReadonlySet<JobName> = new Set([
    'cadastre-lookup-index',
    // The same portal and the same three slots; up to 64 MB each.
    'cadastre-owners-fetch',
    // #3333: the paced walk takes ~10 minutes and holds one of this queue's
    // slots while it does, never the main worker's.
    'cadastre-folder-map',
]);

/** Job names that run on the dedicated push queue. */
export const PUSH_QUEUE_JOBS: ReadonlySet<JobName> = new Set([
    'push-send',
    'push-summary',
    // #2987. On the dedicated queue for `push-send`'s reason and not as a
    // courtesy: a channel post may mention five people, so one post is five
    // jobs, and on the main worker that fan-out would eat its 50/min limiter
    // budget and starve every other job type for the rest of the minute —
    // including the outbox sweep, which is how notifications reach email.
    'person-push-send',
    // The 06:00 drain rides the same queue as the sends it summarises: it is
    // the same fan-out shape (one job per person) and the same reason to keep
    // it off the main worker's limiter budget.
    'person-push-summary',
    // The end-of-window channel push (owner ruling 2026-12-21): one job per
    // person per held window, the same fan-out shape as the sends it closes.
    'channel-push-trailing',
]);
