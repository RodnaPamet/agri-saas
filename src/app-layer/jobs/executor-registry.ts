/**
 * Job Executor Registry — Typed Job Dispatch
 *
 * Provides a central, type-safe registry that maps job names to their
 * executor functions. This decouples job *dispatch* from job *scheduling*,
 * allowing any entrypoint (BullMQ worker, Vercel Cron route, node-cron,
 * CLI scripts) to execute jobs through one unified interface.
 *
 * Architecture:
 *   ┌─────────────┐     ┌──────────────────┐     ┌──────────────┐
 *   │ BullMQ      │────▶│                  │────▶│ automation   │
 *   │ Worker      │     │  ExecutorRegistry │     │ runner       │
 *   ├─────────────┤     │                  │     ├──────────────┤
 *   │ Vercel Cron │────▶│  .execute(name,  │────▶│ evidence     │
 *   │ Route       │     │    payload)       │     │ expiry       │
 *   ├─────────────┤     │                  │     ├──────────────┤
 *   │ node-cron   │────▶│  .getExecutor()  │────▶│ retention    │
 *   │ Scheduler   │     │  .listRegistered()│    │ sweep        │
 *   └─────────────┘     └──────────────────┘     └──────────────┘
 *
 * Usage:
 *   import { executorRegistry } from '@/app-layer/jobs/executor-registry';
 *   const result = await executorRegistry.execute('vendor-renewal-check', {});
 *
 * Adding new jobs:
 *   1. Define payload in types.ts (JobPayloadMap)
 *   2. Create job module (e.g. vendor-renewal-check.ts)
 *   3. Register executor below
 *
 * @module app-layer/jobs/executor-registry
 */
import { logger } from '@/lib/observability/logger';
import { recordJobMetrics } from '@/lib/observability/metrics';
import { env } from '@/env';
import { isCodedFailure } from '@/lib/errors/coded-failure';
import type { JobName, JobPayload, JobRunResult } from './types';

// ─── Executor Contract ──────────────────────────────────────────────

/**
 * Optional context the worker passes to executors that benefit from
 * mid-run observability hooks. Today only `updateProgress` is wired —
 * forwarded by the BullMQ worker as `(p) => job.updateProgress(p)`.
 * The Vercel Cron / node-cron / CLI entrypoints don't supply this
 * (they run outside a BullMQ Job), so executors must treat the
 * callbacks as optional and degrade gracefully when absent.
 *
 * Payload shape is intentionally `unknown` — each executor designs
 * its own progress JSON. The shape MUST NOT carry secrets, raw
 * keys, or anything sensitive: it's surfaced via the public job-
 * status endpoints.
 */
export interface JobExecutorContext {
    /**
     * Report mid-run progress. Called per meaningful boundary
     * (typically per batch / per phase). The callback awaits the
     * underlying transport (BullMQ -> Redis); executors should
     * `await` it so the GET status endpoint sees the latest value
     * immediately.
     */
    updateProgress?: (progress: unknown) => Promise<void>;
}

/**
 * A job executor function.
 *
 * Takes a typed payload and returns a `JobRunResult`.
 * Executors are responsible for:
 *   - Performing the job's business logic
 *   - Using `runJob()` for observability
 *   - Returning a consistent `JobRunResult`
 *   - NOT catching errors (let the registry handle fault isolation)
 *
 * The optional `ctx` argument carries worker-injected hooks (e.g.
 * BullMQ progress reporting). Executors that don't need it can
 * ignore it; entrypoints that don't supply it (cron, CLI) pass
 * nothing.
 */
export type JobExecutor<T extends JobName> = (
    payload: JobPayload<T>,
    ctx?: JobExecutorContext,
) => Promise<JobRunResult>;

// ─── Registry Implementation ────────────────────────────────────────

/**
 * Internal storage for registered executors.
 * Uses `Map` for O(1) lookup and safe iteration.
 */
const executors = new Map<string, JobExecutor<any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * The executor registry — singleton service.
 *
 * Thread-safe in Node.js (single-threaded). Registry mutations
 * (register) should only happen at module load time.
 */
export const executorRegistry = {
    /**
     * Register a job executor.
     *
     * @param name — job name (must match a key in JobPayloadMap)
     * @param executor — async function that processes the job
     * @throws if a duplicate registration is attempted
     */
    register<T extends JobName>(name: T, executor: JobExecutor<T>): void {
        if (executors.has(name)) {
            throw new Error(
                `Duplicate executor registration for job "${name}". ` +
                `Each job must have exactly one executor.`,
            );
        }
        executors.set(name, executor);
        logger.debug('executor registered', {
            component: 'executor-registry',
            jobName: name,
        });
    },

    /**
     * Execute a job by name with fault isolation.
     *
     * If the executor throws, the error is caught, logged, and
     * a failure `JobRunResult` is returned. One failing job
     * never crashes the scheduler or other jobs.
     *
     * @param name — job name
     * @param payload — typed payload
     * @param ctx — optional hooks (e.g. BullMQ progress callback)
     *   forwarded by the worker. Cron / CLI entrypoints leave this
     *   unset; executors that need progress must guard the calls.
     * @returns JobRunResult (always — never throws)
     */
    async execute<T extends JobName>(
        name: T,
        payload: JobPayload<T>,
        ctx?: JobExecutorContext,
    ): Promise<JobRunResult> {
        const executor = executors.get(name);
        const startedAt = new Date().toISOString();
        const startMs = performance.now();
        const jobRunId = crypto.randomUUID();

        if (!executor) {
            logger.error('no executor registered for job', {
                component: 'executor-registry',
                jobName: name,
            });
            return {
                jobName: name,
                jobRunId,
                success: false,
                startedAt,
                completedAt: new Date().toISOString(),
                durationMs: 0,
                itemsScanned: 0,
                itemsActioned: 0,
                itemsSkipped: 0,
                errorMessage: `No executor registered for job "${name}"`,
            };
        }

        try {
            const result = await executor(payload, ctx);
            // ── Record job success metric ──
            recordJobMetrics({
                jobName: name,
                success: result.success,
                durationMs: result.durationMs ?? Math.round(performance.now() - startMs),
            });
            return result;
        } catch (error) {
            const durationMs = Math.round(performance.now() - startMs);
            const errorMessage = error instanceof Error
                ? error.message
                : String(error);
            // Lift the code OFF the thrown error, here, because this is the
            // only place that still holds it: `execute` never rethrows, and
            // the worker's `throw new Error(result.errorMessage)` keeps the
            // sentence and drops everything else. Doing it here also means
            // the cron and CLI entrypoints — which have no BullMQ job to
            // stamp — get the code on the result for free (#1447).
            const coded = isCodedFailure(error) ? error : undefined;

            logger.error('job executor threw', {
                component: 'executor-registry',
                jobName: name,
                jobRunId,
                durationMs,
                error: errorMessage,
            });

            // ── Record job failure metric ──
            recordJobMetrics({ jobName: name, success: false, durationMs });

            return {
                jobName: name,
                jobRunId,
                success: false,
                startedAt,
                completedAt: new Date().toISOString(),
                durationMs,
                itemsScanned: 0,
                itemsActioned: 0,
                itemsSkipped: 0,
                errorMessage,
                errorCode: coded?.code,
                errorParams: coded?.params,
            };
        }
    },

    /**
     * Get the executor for a job name (or undefined).
     * Useful for the BullMQ worker to check registration before dispatch.
     */
    getExecutor<T extends JobName>(name: T): JobExecutor<T> | undefined {
        return executors.get(name) as JobExecutor<T> | undefined;
    },

    /**
     * Check if an executor is registered for a job name.
     */
    has(name: string): boolean {
        return executors.has(name);
    },

    /**
     * List all registered job names.
     */
    listRegistered(): string[] {
        return Array.from(executors.keys());
    },

    /**
     * Total number of registered executors.
     */
    get size(): number {
        return executors.size;
    },

    /**
     * Clear all registrations. **Test-only.**
     * @internal
     */
    _reset(): void {
        executors.clear();
    },
};

// ─── Default Registrations ──────────────────────────────────────────
//
// Each registration uses dynamic import so that heavy modules
// (Prisma, integration SDK, etc.) are only loaded when the job
// actually executes — not at registry import time.
// ─────────────────────────────────────────────────────────────────────

/**
 * Helper: create a normalized JobRunResult from a legacy job's
 * ad-hoc return shape. Jobs that already return JobRunResult
 * should be registered directly.
 */
function makeResult(
    jobName: string,
    startedAt: string,
    startMs: number,
    scanned: number,
    actioned: number,
    skipped: number,
    details?: Record<string, unknown>,
): JobRunResult {
    return {
        jobName,
        jobRunId: crypto.randomUUID(),
        success: true,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - startMs),
        itemsScanned: scanned,
        itemsActioned: actioned,
        itemsSkipped: skipped,
        details,
    };
}

// ── health-check ─────────────────────────────────────────────────────

executorRegistry.register('health-check', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    return makeResult('health-check', startedAt, startMs, 0, 0, 0, {
        enqueuedAt: payload.enqueuedAt,
        message: payload.message ?? 'pong',
        processedAt: new Date().toISOString(),
    });
});

// ── embed-chunks (RAG — feat/ai-rag) ─────────────────────────────────
//
// Embeds the tenant's un-embedded KnowledgeChunk rows (bounded batch), and
// enqueues the next run while a full batch came back, so an article longer
// than one batch is finished rather than left for the sweep.
// tenantId scopes the run via runInTenantContext inside runEmbedChunks;
// the executor requires it (the GLOBAL catalog is embedded by the
// ingestion script, not this job).

executorRegistry.register('embed-chunks', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    if (!payload.tenantId) {
        throw new Error('embed-chunks requires a tenantId (GLOBAL catalog is embedded by the ingestion script).');
    }
    const { runEmbedChunks } = await import('./embed-chunks');
    const r = await runEmbedChunks({ tenantId: payload.tenantId, batchSize: payload.batchSize });
    if (r.more) {
        const { enqueue } = await import('./queue');
        await enqueue('embed-chunks', { tenantId: payload.tenantId, batchSize: payload.batchSize });
    }
    return makeResult(
        'embed-chunks', startedAt, startMs,
        r.scanned, r.embedded, r.scanned - r.embedded,
        { tenantId: r.tenantId, embedded: r.embedded, more: r.more, refused: r.refused ?? null },
    );
});

// ── embed-chunks-sweep ───────────────────────────────────────────────
//
// Every farm's leftovers, one farm after another in one worker slot. Articles
// whose passages lost text are written again first, so the same run embeds them.

executorRegistry.register('embed-chunks-sweep', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runKnowledgeResync } = await import('./reindex-knowledge-article');
    const { runEmbedChunksSweep } = await import('./embed-chunks');
    const resync = await runKnowledgeResync();
    const r = await runEmbedChunksSweep();
    return makeResult(
        'embed-chunks-sweep', startedAt, startMs,
        r.tenants, r.tenants - r.refused - r.failed - r.notReached, r.refused + r.failed + r.notReached,
        { ...r, resyncedArticles: resync.articles - resync.failed, resyncFailed: resync.failed },
    );
});

// ── reindex-knowledge-article (KB agronomy structure PR) ─────────────
//
// Enqueued by publishArticle/archiveArticle/unarchiveArticle. Re-reads
// the article's current state and either paragraph-chunks + replaces its
// KB chunk set (PUBLISHED with content; only the tags are rewritten when the
// paragraphs are unchanged) or removes it (everything else).

executorRegistry.register('reindex-knowledge-article', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runReindexKnowledgeArticle } = await import('./reindex-knowledge-article');
    const r = await runReindexKnowledgeArticle({ tenantId: payload.tenantId, articleId: payload.articleId });
    return makeResult(
        'reindex-knowledge-article', startedAt, startMs,
        r.chunksWritten + r.chunksRemoved, r.chunksWritten, r.chunksRemoved,
        { tenantId: r.tenantId, articleId: r.articleId, action: r.action },
    );
});

// ── push-send ────────────────────────────────────────────────────────
//
// One recipient, both transports. Runs on the dedicated push queue
// (`PUSH_QUEUE_JOBS`) so a fan-out cannot consume the main worker's 50/min
// budget — see `push-send.ts` for why that budget matters.

executorRegistry.register('push-send', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runPushSend } = await import('../jobs/push-send');
    // Destructured rather than spread, following the retired `classify-photo`: naming the
    // fields puts the TENANT AXIS at the executor, where
    // `tests/unit/job-scope-audit.test.ts` looks for it. Passing an opaque
    // `payload` scopes correctly one call away and reads, to that audit and to
    // a human, exactly like an executor that forgot to scope at all.
    const r = await runPushSend({
        tenantId: payload.tenantId,
        recipientUserId: payload.recipientUserId,
        title: payload.title,
        body: payload.body,
        link: payload.link,
        collapseKey: payload.collapseKey,
    });
    // scanned = transports attempted, actioned = transports that accepted.
    // `skipped` is the difference rather than a third count: a transport that
    // is unconfigured, or whose every device failed, delivers to no device, so
    // it is attempted-and-not-delivered — which is exactly "skipped" here.
    //
    // This was TRUE AS INTENT and false as arithmetic until #2171. An
    // unconfigured transport returns without throwing, and `runPushSend`
    // incremented `delivered` on the absence of a throw — so the difference
    // was always 0 and `skipped` could never be anything else. It now counts
    // transports that reached at least one device, so the sentence holds.
    return makeResult(
        'push-send', startedAt, startMs,
        r.attempted, r.delivered, r.attempted - r.delivered,
        { attempted: r.attempted, delivered: r.delivered },
    );
});

// ── person-push-summary ──────────────────────────────────────────────
//
// #3020's 06:00 drain: one push for everything quiet hours held back from a
// person. The tenantless sibling of `push-summary`, and like its neighbour
// below it carries NO `tenantId` — recorded as person-scoped in
// `job-scope-audit` rather than looking like a job that forgot one.

executorRegistry.register('person-push-summary', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runPersonPushSummary } = await import('../jobs/person-push-summary');
    const r = await runPersonPushSummary({
        recipientUserId: payload.recipientUserId,
        nightKey: payload.nightKey,
    });
    // scanned = held items the summary covered, actioned = summaries sent (0
    // or 1), skipped = the difference. A run that found nothing reports all
    // three as zero, which is the honest reading of "the queue was empty"
    // rather than a success it did not achieve.
    return makeResult(
        'person-push-summary', startedAt, startMs,
        r.count, r.delivered, r.count - r.delivered,
        { count: r.count, delivered: r.delivered },
    );
});

// ── channel-push-trailing ────────────────────────────────────────────
//
// The end of a channel push window that held events (owner ruling
// 2026-12-21): one "there is more in {channel}" push, after re-checking that
// the person may still be told. Person-scoped like its two neighbours — a
// channel has no farm — and recorded as such in `job-scope-audit`.

executorRegistry.register('channel-push-trailing', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runChannelPushTrailing } = await import('../jobs/channel-push-trailing');
    const r = await runChannelPushTrailing({
        recipientUserId: payload.recipientUserId,
        channelId: payload.channelId,
        windowId: payload.windowId,
    });
    // scanned = held posts drained, actioned = pushes delivered (0 or 1).
    return makeResult(
        'channel-push-trailing', startedAt, startMs,
        r.held, r.delivered, r.held - r.delivered,
        { held: r.held, delivered: r.delivered, outcome: r.outcome },
    );
});

// ── person-push-send ─────────────────────────────────────────────────
//
// The tenantless sibling of `push-send`: a channel mention, a channel reply or
// a direct message, none of which has a farm. Same queue, same retry shape.

executorRegistry.register('person-push-send', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runPersonPushSend } = await import('../jobs/person-push-send');
    // The WHOLE payload, never a field-by-field copy. This executor used to
    // list the fields one by one, and the list silently lacked `occurredAt`
    // (P11.2): every push left without its commit time, so the push half of
    // the social delivery SLO never had a single sample. A copy like that
    // drops whatever field is added next with nothing failing.
    //
    // Passing the payload through is what makes that impossible, and
    // `tests/unit/jobs/person-push-send-executor.test.ts` holds the two types
    // to the same keys so a field cannot exist on one and not the other.
    //
    // Two names from the old copy are worth keeping. The payload carries a
    // PATH, `farmRelativePath`, and not a link: a channel and a DM have no
    // farm, so the job resolves one for the recipient (`push-send` above keeps
    // `link` because its payload carries a `tenantId`). And the ABSENCE of a
    // `tenantId` is deliberate: `tests/unit/job-scope-audit.test.ts` records
    // this job as person-scoped rather than as one that forgot its tenant.
    const r = await runPersonPushSend(payload);
    // Same arithmetic as `push-send`: scanned = transports attempted,
    // actioned = transports that reached at least one device, skipped = the
    // difference. #2171's correction is inherited rather than re-derived.
    return makeResult(
        'person-push-send', startedAt, startMs,
        r.attempted, r.delivered, r.attempted - r.delivered,
        { attempted: r.attempted, delivered: r.delivered },
    );
});

// ── push-summary ─────────────────────────────────────────────────────
//
// The 06:00 delivery for a quiet-hours window. One per (person, night),
// enforced by the deterministic `jobId` at the enqueue site in `push-send`.

executorRegistry.register('push-summary', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runPushSummary } = await import('../jobs/push-summary');
    const r = await runPushSummary({
        tenantId: payload.tenantId,
        recipientUserId: payload.recipientUserId,
        nightKey: payload.nightKey,
    });
    // scanned = notifications the window held back, actioned = transports that
    // accepted the summary. A night with nothing unread scans 0 and actions 0,
    // which is the ordinary outcome rather than a failure.
    return makeResult(
        'push-summary', startedAt, startMs,
        r.count, r.delivered, 0,
        { count: r.count, delivered: r.delivered },
    );
});

// ── process-outbox ───────────────────────────────────────────────────
//
// Kept separate from `daily-evidence-expiry`, which also flushes: that job's
// flush is a courtesy at the end of its own sweep, not a delivery guarantee,
// and it runs once a day. This one exists only to deliver.

executorRegistry.register('process-outbox', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { processOutbox } = await import('../notifications/processOutbox');
    const r = await processOutbox({ limit: payload.limit ?? 100 });
    // scanned = every row this sweep resolved; actioned = rows that left the
    // building. `skipped` covers both a tenant that disabled notifications and
    // a row another runner claimed first.
    return makeResult(
        'process-outbox', startedAt, startMs,
        r.sent + r.failed + r.skipped, r.sent, r.skipped,
        { sent: r.sent, failed: r.failed, skipped: r.skipped },
    );
});

// ── zero-success-route-check ─────────────────────────────────────────
//
// GLOBAL by construction: it folds per-ROUTE request-outcome counters, and
// the tenant slug is collapsed out of the route label for cardinality. A
// client broken against an endpoint is a property of the endpoint.
//
// `itemsActioned` is the number of routes REPORTED, not a number of rows
// changed — this job only observes. A run that could not read the counters
// reports zero of everything with `outcomeDataAvailable: false`, which is
// UNKNOWN, not clean.

executorRegistry.register('zero-success-route-check', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runZeroSuccessRouteCheck } = await import('./zero-success-route-check');
    const r = await runZeroSuccessRouteCheck({
        windowHours: payload.windowHours,
        minFailures: payload.minFailures,
    });
    return makeResult(
        'zero-success-route-check', startedAt, startMs,
        r.routesObserved, r.findings.length, r.routesObserved - r.findings.length,
        {
            windowHours: r.windowHours,
            bucketsRead: r.bucketsRead,
            outcomeDataAvailable: r.outcomeDataAvailable,
            failingRoutes: r.findings.map((f) => `${f.method} ${f.route}`),
        },
    );
});

// ── daily-evidence-expiry ────────────────────────────────────────────

executorRegistry.register('daily-evidence-expiry', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runDailyEvidenceExpiryNotifications } = await import('./dailyEvidenceExpiry');
    const r = await runDailyEvidenceExpiryNotifications({
        tenantId: payload.tenantId,
        skipOutbox: payload.skipOutbox,
    });
    const totalCreated = r.sweeps.days30.tasksCreated
        + r.sweeps.days7.tasksCreated + r.sweeps.days1.tasksCreated;
    const totalSkipped = r.sweeps.days30.skippedDuplicate
        + r.sweeps.days7.skippedDuplicate + r.sweeps.days1.skippedDuplicate;
    const totalScanned = r.sweeps.days30.scanned
        + r.sweeps.days7.scanned + r.sweeps.days1.scanned;
    return makeResult(
        'daily-evidence-expiry', startedAt, startMs,
        totalScanned, totalCreated, totalSkipped,
        { sweeps: r.sweeps, outbox: r.outbox },
    );
});

// ── data-lifecycle ───────────────────────────────────────────────────

executorRegistry.register('data-lifecycle', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const {
        purgeSoftDeletedOlderThan,
        purgeExpiredEvidenceOlderThan,
        runRetentionSweep,
        purgeIntegrationWebhookEvents,
    } = await import('./data-lifecycle');

    const purgeResults = await purgeSoftDeletedOlderThan({
        tenantId: payload.tenantId,
        dryRun: payload.dryRun,
    });
    const evidencePurge = await purgeExpiredEvidenceOlderThan({
        tenantId: payload.tenantId,
        dryRun: payload.dryRun,
    });
    const retentionResults = await runRetentionSweep({
        tenantId: payload.tenantId,
        dryRun: payload.dryRun,
    });
    const webhookPurge = await purgeIntegrationWebhookEvents({
        tenantId: payload.tenantId,
        dryRun: payload.dryRun,
    });

    const totalScanned = purgeResults.reduce((s, r) => s + r.scanned, 0)
        + evidencePurge.scanned + webhookPurge.scanned
        + retentionResults.reduce((s, r) => s + r.scanned, 0);
    const totalActioned = purgeResults.reduce((s, r) => s + r.purged, 0)
        + evidencePurge.purged + webhookPurge.purged
        + retentionResults.reduce((s, r) => s + r.expired, 0);

    return makeResult(
        'data-lifecycle', startedAt, startMs,
        totalScanned, totalActioned, 0,
        { purgeResults, evidencePurge, retentionResults, webhookPurge },
    );
});

// ── mail-canary ─────────────────────────────────────────────────────

executorRegistry.register('mail-canary', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runMailCanary } = await import('./mail-canary');
    const r = await runMailCanary({ to: payload.to });

    // #2467 — the durable record, written here rather than inside
    // `runMailCanary` so that module keeps no Redis dependency, and written
    // for EVERY outcome rather than only `SENT`: a canary that has been
    // skipping for a week must read differently from one that has been
    // flying, and that is the distinction the job's own docblock is built
    // around. Awaited but never throwing — see `recordMailCanaryRun`. BullMQ
    // already retains this result, but `removeOnComplete` on `inflect-jobs`
    // is a count of 500 against ~71 scheduled completions an hour, so that
    // copy survives ~7h against a 6h period: a race, not a record.
    const { getRedis } = await import('@/lib/redis');
    const { recordMailCanaryRun } = await import('@/lib/email/mail-canary-record');
    const redis = getRedis();
    if (redis) await recordMailCanaryRun(redis, r);

    // scanned = 1 (one send path checked), actioned = 1 only when a real
    // transport accepted it. So the job's own telemetry distinguishes "the
    // canary ran" from "the canary flew", which a single success counter
    // would not.
    return makeResult('mail-canary', startedAt, startMs, 1, r.outcome === 'SENT' ? 1 : 0, 0, {
        outcome: r.outcome,
        provider: r.provider,
        ...(r.detail ? { detail: r.detail } : {}),
    });
});

// ── unverified-account-sweep ────────────────────────────────────────

executorRegistry.register('unverified-account-sweep', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runUnverifiedAccountSweep } = await import('./unverified-account-sweep');
    const { prisma } = await import('@/lib/prisma');
    const r = await runUnverifiedAccountSweep(prisma, { batchSize: payload.batchSize });
    return makeResult(
        'unverified-account-sweep',
        startedAt,
        startMs,
        r.scanned,
        r.deleted,
        // `skipped` is the legacy-route backlog: unverified accounts spared
        // because they hold a farm. Reported through the standard skipped
        // channel so it shows up in job telemetry without a bespoke field.
        r.skippedWithMembership,
    );
});

// ── channel-cards ───────────────────────────────────────────────────
//
// P9.4's daily card generation (#2938). Carries NO `tenantId`: a channel has
// none, so `job-scope-audit` records it as person/platform-scoped rather than
// as a job that forgot one.

executorRegistry.register('channel-cards', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runChannelCards } = await import('./channel-cards');
    const r = await runChannelCards();
    // The PER-KIND arithmetic stays in the job's own log line, because a
    // single triple cannot say WHICH kind was dormant — the whole point of
    // that reading.
    /*
     * scanned is the sum of ELIGIBLE channels across every kind — the card
     * OPPORTUNITIES this run had — not the channel count.
     *
     * It was `byKind.NEWS.channels` while NEWS was the only kind, and that
     * arithmetic breaks the moment there are four: `cards` now sums all of
     * them, so against the number of channels `skipped` could go NEGATIVE.
     * A negative skip is not a wrong number so much as a nonsense one, and it
     * would appear only on a day when several kinds fired — the days least
     * likely to be examined (#3063).
     */
    const kinds = Object.values(r.byKind);
    const opportunities = kinds.reduce((n, k) => n + k.eligible, 0);
    return makeResult(
        'channel-cards', startedAt, startMs,
        opportunities, r.cards, Math.max(0, opportunities - r.cards),
        { cards: r.cards, byKind: r.byKind },
    );
});

// ── zarnoborsa-pull ─────────────────────────────────────────────────
//
// #3081. Reads the Playwright container's handoff file. Tenantless: the price
// catalogue has no farm.

executorRegistry.register('zarnoborsa-pull', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runZarnoBorsaPull } = await import('./zarnoborsa-pull');
    const r = await runZarnoBorsaPull();
    // scanned = rows the fetch handed over, actioned = points written,
    // skipped = the difference. The job's own log line carries the VERDICT and
    // the reason, because this triple cannot say whether zero meant a missing
    // file, a paywalled read or a quiet market — and those want different
    // responses.
    return makeResult(
        'zarnoborsa-pull', startedAt, startMs,
        r.received, r.pointsWritten, Math.max(0, r.received - r.pointsWritten),
        { verdict: r.verdict, reason: r.reason, unmappedProducts: r.unmappedProducts },
    );
});

// ── mzh-prices-pull ─────────────────────────────────────────────────
//
// #3136. Reads МЗХ's weekly «Оперативен анализ» and stores the purchase
// prices. Tenantless: the price catalogue has no farm.

executorRegistry.register('mzh-prices-pull', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runMzhPricesPull } = await import('./mzh-prices-pull');
    const r = await runMzhPricesPull();
    // scanned = rows the grain table offered, actioned = points written,
    // skipped = the difference. The job's own log line carries the VERDICT,
    // because this triple cannot tell an unpublished week from an unreadable
    // bulletin — and those want different responses.
    return makeResult(
        'mzh-prices-pull', startedAt, startMs,
        r.received, r.pointsWritten, Math.max(0, r.received - r.pointsWritten),
        {
            verdict: r.verdict,
            bulletinDate: r.bulletinDate,
            asOf: r.asOf,
            unmappedLabels: r.unmappedLabels,
            noDataLabels: r.noDataLabels,
            missingCommodities: r.missingCommodities,
        },
    );
});

// ── source-document-watch ───────────────────────────────────────────
//
// #3146. Hashes the documents the agro calendar CITES and flags one that
// changed. Tenantless: a cited publication has no farm.

executorRegistry.register('source-document-watch', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runSourceDocumentWatch } = await import('./source-document-watch');
    const r = await runSourceDocumentWatch();
    // scanned = citations the calendar offered, actioned = documents READ,
    // skipped = those that could not be. The triple cannot say WHY a zero
    // happened — "every citation holds" and "nothing could be reached" are
    // both `changed: 0` — so the verdict rides in the meta, and the job's
    // own log line carries the named failures.
    const read = r.firstSeen + r.unchanged + r.changed + r.alreadyFlagged;
    return makeResult(
        'source-document-watch', startedAt, startMs,
        r.watched, read, r.failures.length,
        {
            verdict: r.verdict,
            firstSeen: r.firstSeen,
            unchanged: r.unchanged,
            changed: r.changed,
            alreadyFlagged: r.alreadyFlagged,
            flaggedTotal: r.flaggedTotal,
            failures: r.failures,
            unclassified: r.unclassified,
        },
    );
});

// ── farm-sector-figures ──────────────────────────────────────────────────

executorRegistry.register('farm-sector-figures', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runFarmSectorFigures } = await import('./farm-sector-figures');
    const r = await runFarmSectorFigures();
    // scanned = the two documents, actioned = figures that changed, skipped =
    // what went wrong, each named in the meta.
    return makeResult(
        'farm-sector-figures', startedAt, startMs,
        2, r.changed.length, r.problems.length,
        { read: r.read, changed: r.changed, problems: r.problems, mail: r.mail },
    );
});

// ── source-document-discovery ───────────────────────────────────────
//
// #3146, second slice. Reads МЗХ's listing pages for NEW documents and emails
// the owner; since #3308 it also stores each analysed document's summary for
// the farmers' «Начало» feed. Tenantless: a publication has no farm.

executorRegistry.register('source-document-discovery', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runSourceDocumentDiscovery } = await import('./source-document-discovery');
    const r = await runSourceDocumentDiscovery();
    // scanned = listings, actioned = new documents announced, skipped =
    // listings that could not be read. The meta names each listing's status,
    // because "nothing new" over a listing that did not parse is not news.
    const unread = r.listings.filter((l) => l.status !== 'read').length;
    return makeResult(
        'source-document-discovery', startedAt, startMs,
        r.listings.length, r.notified, unread,
        { found: r.found, notified: r.notified, mail: r.mail, listings: r.listings },
    );
});

// ── channel-digest ──────────────────────────────────────────────────
//
// P9.7's opt-in 07:15 recap (#2941). Tenantless for the same reason as
// `channel-cards` above: a channel has no farm.

executorRegistry.register('channel-digest', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runChannelDigest } = await import('./channel-digest');
    const r = await runChannelDigest();
    // scanned = people eligible by preference, actioned = digests sent,
    // skipped = the rest. The job's own log line carries `dueNow` and the
    // intermediate `due` / `withActivity` counts, because one triple cannot
    // separate "outside the delivery window" from "nobody had activity" —
    // and those two zeros mean opposite things.
    return makeResult(
        'channel-digest', startedAt, startMs,
        r.candidates, r.sent, r.candidates - r.sent,
        { due: r.due, withActivity: r.withActivity, sent: r.sent },
    );
});

// ── exchange-expiry-sweep ───────────────────────────────────────────

executorRegistry.register('exchange-expiry-sweep', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runExchangeExpirySweep } = await import('./exchange-expiry-sweep');
    const { prisma } = await import('@/lib/prisma');
    const r = await runExchangeExpirySweep(prisma, { batchSize: payload.batchSize });
    return makeResult(
        'exchange-expiry-sweep',
        startedAt,
        startMs,
        r.scanned,
        r.transitionedToExpired,
        0,
    );
});

executorRegistry.register('soil-fetch', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    // Tenant-scoped: soil is fetched + persisted under the payload tenant's
    // RLS context (runSoilFetch builds a tenant ctx from payload.tenantId).
    if (!payload.tenantId) {
        throw new Error('soil-fetch requires a tenantId in the payload.');
    }
    const { runSoilFetch } = await import('./soil-fetch');
    const r = await runSoilFetch(payload);
    return makeResult(
        'soil-fetch', startedAt, startMs,
        r.scanned, r.populated, r.skipped,
        { scanned: r.scanned, populated: r.populated, skipped: r.skipped },
    );
});

// ── task-due-notification ───────────────────────────────────────────

executorRegistry.register('task-due-notification', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { processTaskDueNotifications } = await import(
        './task-due-notification'
    );
    const { prisma } = await import('@/lib/prisma');
    const r = await processTaskDueNotifications(prisma, {
        tenantId: payload.tenantId,
        tz: env.NOTIFICATIONS_TZ,
    });
    return makeResult(
        'task-due-notification',
        startedAt,
        startMs,
        r.scanned,
        r.created,
        r.skippedDuplicate,
        { byWindow: r.byWindow },
    );
});

// ── retention-sweep ──────────────────────────────────────────────────

executorRegistry.register('retention-sweep', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runEvidenceRetentionSweep } = await import('./retention');
    const r = await runEvidenceRetentionSweep({
        tenantId: payload.tenantId,
        dryRun: payload.dryRun,
    });
    return makeResult(
        'retention-sweep', startedAt, startMs,
        r.scanned, r.archived, 0,
        { expired: r.expired, dryRun: r.dryRun },
    );
});

// ── promotion-lead-retention ─────────────────────────────────────────

executorRegistry.register('promotion-lead-retention', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runPromotionLeadRetentionSweep } = await import('./promotion-lead-retention');
    const r = await runPromotionLeadRetentionSweep({ dryRun: payload.dryRun });
    return makeResult(
        'promotion-lead-retention', startedAt, startMs,
        r.expired + r.purged, r.expired, 0,
        { expired: r.expired, purged: r.purged, dryRun: r.dryRun },
    );
});

// ── insurance-lead-retention ─────────────────────────────────────────

executorRegistry.register('insurance-lead-retention', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runInsuranceLeadRetentionSweep } = await import('./insurance-lead-retention');
    const r = await runInsuranceLeadRetentionSweep({ dryRun: payload.dryRun });
    return makeResult(
        'insurance-lead-retention', startedAt, startMs,
        r.deleted, r.deleted, 0,
        { deleted: r.deleted, dryRun: r.dryRun },
    );
});

// ── referral-lead-retention ──────────────────────────────────────────

executorRegistry.register('referral-lead-retention', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runReferralLeadRetentionSweep } = await import('./referral-lead-retention');
    const r = await runReferralLeadRetentionSweep({ dryRun: payload.dryRun });
    return makeResult(
        'referral-lead-retention', startedAt, startMs,
        r.deleted, r.deleted, 0,
        { deleted: r.deleted, dryRun: r.dryRun },
    );
});

// ── lease-expiry-sweep (land administration) ─────────────────────────

executorRegistry.register('lease-expiry-sweep', async (payload) => {
    const { runLeaseExpirySweep } = await import('./lease-expiry-sweep');
    const { result } = await runLeaseExpirySweep({
        tenantId: payload.tenantId,
        withinDays: payload.withinDays,
    });
    return result;
});

// ── art70-reminder (#4096) ────────────────────────────────────────────

executorRegistry.register('art70-reminder', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runArt70Reminder } = await import('./art70-reminder');
    const r = await runArt70Reminder({ tenantId: payload.tenantId });
    return makeResult('art70-reminder', startedAt, startMs, r.farms, r.notified + r.changesNotified, 0, { due: r.due, changed: r.changed, skippedReason: r.skippedReason });
});

// ── law-reminder (#4110) ──────────────────────────────────────────────

executorRegistry.register('law-reminder', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runLawReminder } = await import('./law-reminder');
    const r = await runLawReminder({ tenantId: payload.tenantId });
    const written = Object.values(r.notified).reduce((sum, n) => sum + n, 0);
    return makeResult('law-reminder', startedAt, startMs, r.farms, written, r.unread, { due: r.due, notified: r.notified });
});

// ── expiry-reminder (#4110) ───────────────────────────────────────────

executorRegistry.register('expiry-reminder', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runExpiryReminder } = await import('./expiry-reminder');
    const r = await runExpiryReminder({ tenantId: payload.tenantId });
    return makeResult('expiry-reminder', startedAt, startMs, r.lots + r.machines + r.certificates, r.productsNotified + r.machinesNotified + r.certificatesNotified, 0, { ...r });
});

// ── contract-delivery-window-sweep (grain fulfilment) ────────────────

executorRegistry.register('contract-delivery-window-sweep', async (payload) => {
    const { runContractDeliveryWindowSweep } = await import(
        './contract-delivery-window-sweep'
    );
    const { result } = await runContractDeliveryWindowSweep({
        tenantId: payload.tenantId,
        withinDays: payload.withinDays,
    });
    return result;
});

// ── reconcile-inventory-ledgers (data-integrity) ─────────────────────

executorRegistry.register('reconcile-inventory-ledgers', async (payload) => {
    const { runReconcileInventoryLedgers } = await import('./reconcile-inventory-ledgers');
    const { result } = await runReconcileInventoryLedgers({ tenantId: payload.tenantId });
    return result;
});

// ── dem-tile-sync (#3549) ────────────────────────────────────────────
//
// Tenantless: elevation is one global catalogue, read for every farm's fields.

executorRegistry.register('dem-tile-sync', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runDemTileSync } = await import('./dem-tile-sync');
    const { prisma } = await import('@/lib/prisma');
    const r = await runDemTileSync(prisma);
    // scanned = tiles needed, actioned = tiles fetched now, skipped = tiles
    // already held. `absent` (sea) rides in the meta: a fetch that found no
    // tile is neither a load nor a skip.
    return makeResult(
        'dem-tile-sync', startedAt, startMs,
        r.needed, r.loaded.length, r.alreadyHeld,
        { loaded: r.loaded, absent: r.absent },
    );
});

// ── landscape-feature-scan (#3575) ───────────────────────────────────
//
// `{ tenantId, parcelId }` scans one parcel; `{}` is the nightly sweep.

executorRegistry.register('landscape-feature-scan', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runLandscapeFeatureScan } = await import('./landscape-feature-scan');
    const r = await runLandscapeFeatureScan({ tenantId: payload.tenantId, parcelId: payload.parcelId });
    return makeResult(
        'landscape-feature-scan', startedAt, startMs,
        r.candidates, r.scanned, r.skipped,
        { features: r.features },
    );
});

// ── sentinel-ndvi-sync (#3582) ───────────────────────────────────────

executorRegistry.register('sentinel-ndvi-sync', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runSentinelNdviSync } = await import('./sentinel-ndvi-sync');
    const r = await runSentinelNdviSync({ tenantId: payload.tenantId, parcelId: payload.parcelId });
    return makeResult('sentinel-ndvi-sync', startedAt, startMs, r.candidates, r.synced, r.skipped, { months: r.months, clearedSuspect: r.clearedSuspect, lowScrub: r.lowScrub });
});

// ── weather-pull (Agro-intel) ────────────────────────────────────────

executorRegistry.register('weather-pull', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runWeatherPull } = await import('./weather-pull');
    const r = await runWeatherPull({ tenantId: payload.tenantId });
    return makeResult(
        'weather-pull', startedAt, startMs,
        r.scanned, r.created, 0,
        { tenants: r.tenants, scanned: r.scanned, created: r.created, signals: r.signals },
    );
});

// ── market-prices-pull (Trends) ──────────────────────────────────────

executorRegistry.register('market-prices-pull', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runMarketPricesPull } = await import('./market-prices-pull');
    const r = await runMarketPricesPull({ source: payload.source });
    return makeResult(
        'market-prices-pull', startedAt, startMs,
        r.pointsUpserted + r.listingsScanned, r.pointsUpserted, r.suppressed,
        {
            sources: r.sources,
            seriesTouched: r.seriesTouched,
            pointsUpserted: r.pointsUpserted,
            listingsScanned: r.listingsScanned,
            suppressed: r.suppressed,
        },
    );
});

// ── market-prices-barchart (intraday delayed MATIF) ──────────────────
// Runs the SAME pull scoped to the Barchart source only. Scheduled every
// ~20 min on weekdays, but ONLY when BARCHART_API_KEY is set; without the
// key the pull no-ops, so this executor is a cheap guard either way.
executorRegistry.register('market-prices-barchart', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runMarketPricesPull } = await import('./market-prices-pull');
    const r = await runMarketPricesPull({ source: 'barchart' });
    return makeResult(
        'market-prices-barchart', startedAt, startMs,
        r.pointsUpserted, r.pointsUpserted, r.suppressed,
        {
            sources: r.sources,
            seriesTouched: r.seriesTouched,
            pointsUpserted: r.pointsUpserted,
        },
    );
});

// ── market-news-pull (Trends → News) ─────────────────────────────────

executorRegistry.register('market-news-pull', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runMarketNewsPull } = await import('./market-news-pull');
    const r = await runMarketNewsPull({ feedSlug: payload.feedSlug });
    return makeResult(
        'market-news-pull', startedAt, startMs,
        r.fetched, r.upserted, r.pruned,
        { feeds: r.feeds, fetched: r.fetched, upserted: r.upserted, pruned: r.pruned },
    );
});

// ── news-event-extraction (calendar roadmap PR 3 — AI news calendar events) ──
// Daily extraction of subsidy/regulation dates from the GLOBAL policy-news
// cache via Claude Haiku. Scheduled ONLY when ANTHROPIC_API_KEY is set (see
// schedules.ts); without the key the run no-ops
// (isNewsEventExtractionConfigured() gate inside the job), so this
// executor is a cheap guard either way.
executorRegistry.register('news-event-extraction', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runNewsEventExtraction } = await import('./news-event-extraction');
    const r = await runNewsEventExtraction({ lookbackHours: payload.lookbackHours });
    return makeResult(
        'news-event-extraction', startedAt, startMs,
        r.scanned, r.created, r.skipped,
        { scanned: r.scanned, extracted: r.extracted, created: r.created, skipped: r.skipped },
    );
});

// ── support-scheme-extraction ────────────────────────────────────────
//
// The schedule only registers when ANTHROPIC_API_KEY is set, but an ad-hoc /
// CLI / API-triggered run reaches this executor regardless — the job's own
// `isSupportSchemeExtractionConfigured()` gate makes that a clean no-op.

executorRegistry.register('support-scheme-extraction', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runSupportSchemeExtraction } = await import('./support-scheme-extraction');
    const r = await runSupportSchemeExtraction({ lookbackHours: payload.lookbackHours });
    return makeResult(
        'support-scheme-extraction', startedAt, startMs,
        r.scanned, r.created, r.skipped,
        { scanned: r.scanned, extracted: r.extracted, created: r.created, skipped: r.skipped },
    );
});

// ── deadline-monitor ─────────────────────────────────────────────────

executorRegistry.register('deadline-monitor', async (payload) => {
    const { runDeadlineMonitor } = await import('./deadline-monitor');
    const { result } = await runDeadlineMonitor({
        tenantId: payload.tenantId,
        windows: payload.windows,
    });
    return result;
});

// ── evidence-expiry-monitor ──────────────────────────────────────────

executorRegistry.register('evidence-expiry-monitor', async (payload) => {
    const { runEvidenceExpiryMonitor } = await import('./evidence-expiry-monitor');
    const { result } = await runEvidenceExpiryMonitor({
        tenantId: payload.tenantId,
        windows: payload.windows,
    });
    return result;
});

// ── evidence-stale-review-sweep ──────────────────────────────────────
//
// Written 2026-05-22, registered 2026-08-05. In between it had zero callers:
// `nextReviewDate` was settable, shown in the compliance calendar, and counted
// by the dashboard's overdue tile, while nothing ever acted on it. Evidence
// aged past its review date holding status APPROVED, and readiness counted it
// as fresh — the precise failure the usecase's own docblock describes.

executorRegistry.register('evidence-stale-review-sweep', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runEvidenceStaleReviewSweep } = await import(
        '../usecases/evidence-stale-review-sweep'
    );
    const r = await runEvidenceStaleReviewSweep({ tenantId: payload.tenantId });
    return makeResult(
        'evidence-stale-review-sweep', startedAt, startMs,
        r.transitioned, r.transitioned, 0,
        { transitioned: r.transitioned },
    );
});

// ── notice-triage-alert ──────────────────────────────────────────────

executorRegistry.register('notice-triage-alert', async (payload) => {
    const { runNoticeTriageAlert } = await import('./notice-triage-alert');
    const { result } = await runNoticeTriageAlert({ limit: payload.limit });
    return result;
});

// ── epord-reminder (#3654) ────────────────────────────────────────────

executorRegistry.register('epord-reminder', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { processEpordReminders } = await import('./epord-reminder');
    const { prisma } = await import('@/lib/prisma');
    const r = await processEpordReminders(prisma, { tenantId: payload.tenantId });
    return makeResult(
        'epord-reminder',
        startedAt,
        startMs,
        r.scanned,
        r.created,
        r.skippedDuplicate + r.skippedNoticed,
        { inWindow: r.inWindow, skippedNoticed: r.skippedNoticed },
    );
});

// ── launch-rollback-guard (P11.8) ─────────────────────────────────────

executorRegistry.register('launch-rollback-guard', async () => {
    const { runLaunchRollbackGuard } = await import('./launch-rollback-guard');
    const { result } = await runLaunchRollbackGuard();
    return result;
});

// ── referral-lead-alert (P10.5 §1b) ──────────────────────────────────

executorRegistry.register('referral-lead-alert', async (payload) => {
    const { runReferralLeadAlert } = await import('./referral-lead-alert');
    const { result } = await runReferralLeadAlert({ limit: payload.limit });
    return result;
});

// ── document-drive-copy-sweep («Документи», #2495 step 4) ────────────

executorRegistry.register('document-drive-copy-sweep', async (payload) => {
    const { runDocumentDriveCopySweep } = await import('./document-drive-copy-sweep');
    const { result } = await runDocumentDriveCopySweep({ limit: payload.limit });
    return result;
});

// ── document-retention-sweep («Документи», #2495 step 5) ─────────────

executorRegistry.register('document-retention-sweep', async (payload) => {
    const { runDocumentRetentionSweep } = await import('./document-retention-sweep');
    const { result } = await runDocumentRetentionSweep({ limit: payload.limit });
    return result;
});

// ── account-erasure-sweep ────────────────────────────────────────────

executorRegistry.register('account-erasure-sweep', async (payload) => {
    const { runAccountErasureSweep } = await import('./account-erasure-sweep');
    const { result } = await runAccountErasureSweep({ limit: payload.limit });
    return result;
});

// ── farm-erasure-sweep ───────────────────────────────────────────────

executorRegistry.register('farm-erasure-sweep', async (payload) => {
    const { runFarmErasureSweep } = await import('./farm-erasure-sweep');
    const { result } = await runFarmErasureSweep({ limit: payload.limit });
    return result;
});

// ── deletion-ledger ──────────────────────────────────────────────────

executorRegistry.register('deletion-ledger', async (payload) => {
    const { runDeletionLedger } = await import('./deletion-ledger');
    const { result } = await runDeletionLedger(payload);
    return result;
});

// ── farm-media-retention ─────────────────────────────────────────────

executorRegistry.register('farm-media-retention', async (payload) => {
    const { runFarmMediaRetention } = await import('./farm-media-retention');
    const { result } = await runFarmMediaRetention({ limit: payload.limit, dryRun: payload.dryRun });
    return result;
});

// ── dsa-record-retention ─────────────────────────────────────────────

executorRegistry.register('dsa-record-retention', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runDsaRecordRetention } = await import('./dsa-record-retention');
    const r = await runDsaRecordRetention({ dryRun: payload.dryRun });
    const deleted = r.actions + r.statements + r.reports + r.snapshots + r.scores;
    return makeResult('dsa-record-retention', startedAt, startMs, deleted, deleted, 0, { ...r });
});

// ── dsa-recipient-count ──────────────────────────────────────────────

executorRegistry.register('dsa-recipient-count', async () => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runDsaRecipientCount } = await import('./dsa-recipient-count');
    const r = await runDsaRecipientCount();
    return makeResult(
        'dsa-recipient-count', startedAt, startMs,
        r.recorded.length + r.alreadyRecorded, r.recorded.length, 0,
        { recorded: r.recorded, alreadyRecorded: r.alreadyRecorded, notMeasured: r.notMeasured },
    );
});

// ── usage-event-retention ────────────────────────────────────────────

executorRegistry.register('usage-event-retention', async (payload) => {
    const { runUsageEventRetention } = await import('./usage-event-retention');
    const { result } = await runUsageEventRetention({
        chunk: payload.chunk as number | undefined,
        maxChunks: payload.maxChunks as number | undefined,
        before: payload.before as string | undefined,
    });
    return result;
});

// ── personal-data-retention ──────────────────────────────────────────

executorRegistry.register('personal-data-retention', async (payload) => {
    const { runPersonalDataRetentionJob } = await import('./personal-data-retention');
    const { result } = await runPersonalDataRetentionJob({ dryRun: payload.dryRun as boolean | undefined });
    return result;
});

// ── machine-area-alert ───────────────────────────────────────────────

executorRegistry.register('machine-area-alert', async (payload) => {
    const { runMachineAreaAlert } = await import('./machine-area-alert');
    const { result } = await runMachineAreaAlert({
        tenantId: payload.tenantId,
        now: payload.now,
    });
    return result;
});

// ── machine-position-sweep ───────────────────────────────────────────

executorRegistry.register('machine-position-sweep', async (payload) => {
    const { runMachinePositionSweep } = await import('./machine-position-sweep');
    const { result } = await runMachinePositionSweep({
        limit: payload.limit,
        today: payload.today,
    });
    return result;
});

// ── worked-parcel-derivation ─────────────────────────────────────────

executorRegistry.register('worked-parcel-derivation', async (payload) => {
    const { runWorkedParcelDerivation } = await import('./worked-parcel-derivation');
    const { result } = await runWorkedParcelDerivation({
        tenantId: payload.tenantId,
        date: payload.date,
    });
    return result;
});

// ── notice-score ─────────────────────────────────────────────────────

executorRegistry.register('notice-score', async (payload) => {
    const { runNoticeScore } = await import('./notice-score');
    const { result } = await runNoticeScore({ limit: payload.limit });
    return result;
});

// ── channel-auto-hide ────────────────────────────────────────────────

executorRegistry.register('channel-auto-hide', async (payload) => {
    const { runChannelAutoHide } = await import('./channel-auto-hide');
    const { result } = await runChannelAutoHide({ limit: payload.limit });
    return result;
});

// ── memory-extract ───────────────────────────────────────────────────

executorRegistry.register('memory-extract', async (payload) => {
    const { runMemoryExtract } = await import('./memory-extract');
    const { result } = await runMemoryExtract({ limit: payload.limit, idleMinutes: payload.idleMinutes });
    return result;
});

// ── statement-dispatch ───────────────────────────────────────────────

executorRegistry.register('statement-dispatch', async (payload) => {
    const { runStatementDispatch } = await import('./statement-dispatch');
    const { result } = await runStatementDispatch({ limit: payload.limit });
    return result;
});

// ── notice-outcome-dispatch ──────────────────────────────────────────

executorRegistry.register('notice-outcome-dispatch', async (payload) => {
    const { runNoticeOutcomeDispatch } = await import('./notice-outcome-dispatch');
    const { result } = await runNoticeOutcomeDispatch(payload);
    return result;
});

// ── notification-dispatch ────────────────────────────────────────────

executorRegistry.register('notification-dispatch', async (payload) => {
    const { runNotificationDispatch } = await import('./notification-dispatch');
    const { result } = await runNotificationDispatch({
        tenantId: payload.tenantId,
        categories: payload.categories,
        windows: payload.windows,
    });
    return result;
});

// ── sync-pull ────────────────────────────────────────────────────────

executorRegistry.register('sync-pull', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runSyncPull } = await import('./sync-pull');
    await runSyncPull(payload);
    return makeResult('sync-pull', startedAt, startMs, 1, 1, 0, {
        provider: payload.mappingKey.provider,
        remoteEntityType: payload.mappingKey.remoteEntityType,
    });
});

// ── compliance-snapshot ──────────────────────────────────────────────

executorRegistry.register('compliance-snapshot', async (payload) => {
    const { runSnapshotJob } = await import('./snapshot');
    const { result } = await runSnapshotJob({
        tenantId: payload.tenantId,
        date: payload.date ? new Date(payload.date) : undefined,
    });
    return result;
});

// ── key-rotation (Epic B.3) ──────────────────────────────────────────

executorRegistry.register('key-rotation', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runKeyRotation } = await import('./key-rotation');
    const r = await runKeyRotation({
        tenantId: payload.tenantId,
        initiatedByUserId: payload.initiatedByUserId,
        requestId: payload.requestId,
    });
    return makeResult(
        'key-rotation',
        startedAt,
        startMs,
        r.totalScanned,
        r.totalRewritten,
        0,
        {
            tenantId: r.tenantId,
            dekRewrapped: r.dekRewrapped,
            dekRewrapError: r.dekRewrapError,
            perField: r.perField,
            totalErrors: r.totalErrors,
            jobRunId: r.jobRunId,
        },
    );
});

// ── tenant-dek-rotation (Epic F.2 follow-up) ────────────────────────

executorRegistry.register('tenant-dek-rotation', async (payload, ctx) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runTenantDekRotation } = await import('./tenant-dek-rotation');
    const r = await runTenantDekRotation({
        tenantId: payload.tenantId,
        initiatedByUserId: payload.initiatedByUserId,
        requestId: payload.requestId,
        batchSize: payload.batchSize,
        // GAP-22: forward the worker's progress callback so the GET
        // /admin/tenant-dek-rotation status endpoint sees live
        // counters mid-rotation, not just empty progress until the
        // job completes.
        onProgress: ctx?.updateProgress,
    });
    return makeResult(
        'tenant-dek-rotation',
        startedAt,
        startMs,
        r.totalScanned,
        r.totalRewritten,
        r.totalSkipped,
        {
            tenantId: r.tenantId,
            previousEncryptedDekCleared: r.previousEncryptedDekCleared,
            perField: r.perField,
            totalErrors: r.totalErrors,
            jobRunId: r.jobRunId,
        },
    );
});

// ── evidence-import (Epic 43.3) ──────────────────────────────────────
//
// One job invocation per uploaded ZIP. The HTTP layer stages the
// archive under `temp/<tenantId>/...` and enqueues this job; the
// worker streams the archive, runs the safety guards, and creates
// individual evidence rows via `uploadEvidenceFile`. See
// `evidence-import.ts` for the full safety bound + cleanup flow.

executorRegistry.register('evidence-import', async (payload, ctx) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runEvidenceImport } = await import('./evidence-import');
    const r = await runEvidenceImport(payload, async (progress) => {
        // Forward live counters to the BullMQ progress channel so the
        // GET /evidence/imports/:jobId status endpoint can show
        // mid-flight progress instead of waiting for completion.
        if (ctx?.updateProgress) {
            await ctx.updateProgress(progress);
        }
    });
    return makeResult(
        'evidence-import',
        startedAt,
        startMs,
        r.totalEntries,
        r.extracted,
        r.skipped + r.errored,
        {
            tenantId: r.tenantId,
            extracted: r.extracted,
            skipped: r.skipped,
            errored: r.errored,
            evidenceIds: r.evidenceIds,
            skipReasons: r.skipReasons,
            firstError: r.firstError,
            jobRunId: r.jobRunId,
        },
    );
});

// SP-3 — SharePoint delta sync (one connection).
executorRegistry.register('sharepoint-delta-sync', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runSharePointDeltaSyncJob } = await import('./sharepoint-delta-sync');
    const r = await runSharePointDeltaSyncJob(payload);
    return makeResult('sharepoint-delta-sync', startedAt, startMs, r.drivesSynced, r.reimported, r.staled, {
        tenantId: payload.tenantId,
        connectionId: payload.connectionId,
        reimported: r.reimported,
        staled: r.staled,
    });
});

// SP-3 — daily fan-out across all enabled SharePoint connections.
executorRegistry.register('sharepoint-delta-sync-dispatch', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runSharePointDeltaSyncDispatch } = await import('./sharepoint-delta-sync');
    const r = await runSharePointDeltaSyncDispatch(payload);
    return makeResult('sharepoint-delta-sync-dispatch', startedAt, startMs, r.connections, r.dispatched, 0, {
        connections: r.connections,
        dispatched: r.dispatched,
    });
});

// ── spatial-import (parcel-boundary upload hardening) ────────────────
//
// One job invocation per staged shapefile/KML/GeoJSON. The HTTP layer
// enforces the per-format byte cap + stages the upload; the worker
// parses it off-thread under a 30s budget, enforces the parcel-
// complexity caps, validates every geometry's topology (ST_IsValid),
// and only then replaces the location's parcels. See `spatial-import.ts`
// for the full defence-layer flow.
executorRegistry.register('spatial-import', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runLocationSpatialImport } = await import('./spatial-import');
    const r = await runLocationSpatialImport(payload);
    return makeResult(
        'spatial-import', startedAt, startMs,
        r.parcelCount, r.parcelCount, r.skipped,
        {
            tenantId: r.tenantId,
            locationId: r.locationId,
            fileRecordId: r.fileRecordId,
            format: r.format,
            parcelCount: r.parcelCount,
            // How the import RECONCILED, which is the only place a client can
            // learn it: the poll route returns this envelope verbatim.
            //
            // `parcelCount` is `matched + created` — the shapes the FILE
            // contained. `flagged` is NOT part of it: those are existing
            // parcels the file omitted, kept with their history and marked.
            // Adding them into a "imported N parcels" line overstates it.
            matched: r.matched,
            created: r.created,
            flagged: r.flagged,
            bounds: r.bounds,
            jobRunId: r.jobRunId,
        },
    );
});

// ── cadastre-import (КАИС OpenData import by identifier) ─────────────
//
// One job invocation per staged identifier list. Groups by ЕКАТТЕ, fetches
// each settlement's land-parcels archive from КАИС OpenData (cache-first via
// the global CadastreArchive row), parses + selects the requested features,
// strips owner-ish attributes, reprojects КС2005 → 4326, and appends them to
// the location. Reports identifiers not found, and those whose settlement
// could not be read (#3334). See `cadastre-import.ts`.
executorRegistry.register('cadastre-import', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runCadastreImport } = await import('./cadastre-import');
    const r = await runCadastreImport(payload);
    return makeResult(
        'cadastre-import', startedAt, startMs,
        r.requested, r.imported, r.notFound.length + r.unavailable.length,
        {
            tenantId: r.tenantId,
            locationId: r.locationId,
            requested: r.requested,
            imported: r.imported,
            notFound: r.notFound,
            // Settlements КАИС did not serve this time (#3334): ask again,
            // unlike `notFound`.
            unavailable: r.unavailable,
            ekatteCached: r.ekatteCached,
            ekatteFetched: r.ekatteFetched,
            bounds: r.bounds,
            jobRunId: r.jobRunId,
        },
    );
});

// ── cadastre-owners-fetch ─────────────────────────────────────────────
//
// One settlement's ownership register into the global CadastreOwner cache.
// GLOBAL, like cadastre-lookup-index below. See `cadastre-owners-fetch.ts`.
executorRegistry.register('cadastre-owners-fetch', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runCadastreOwnersFetch } = await import('./cadastre-owners-fetch');
    const { stored } = await runCadastreOwnersFetch(payload);
    return makeResult('cadastre-owners-fetch', startedAt, startMs, stored, stored, 0, { ekatte: payload.ekatte });
});

// ── cadastre-lookup-index (#3307) ─────────────────────────────────────
//
// One invocation per settlement the lookup by identifier has no fresh index
// for, queued with BullMQ deduplication keyed by the ЕКАТТЕ. Resolves the
// settlement's КАИС archive through the import's cache-first code, parses it,
// reprojects every outline to WGS84 and replaces the settlement's rows in the
// global CadastreLookupParcel index. GLOBAL — no tenant axis (see
// tests/unit/job-scope-audit.test.ts). See `cadastre-lookup-index.ts`.
executorRegistry.register('cadastre-lookup-index', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runCadastreLookupIndex } = await import('./cadastre-lookup-index');
    const r = await runCadastreLookupIndex(payload);
    return makeResult(
        'cadastre-lookup-index', startedAt, startMs,
        r.parcels + r.skipped, r.parcels, r.skipped,
        {
            ekatte: r.ekatte,
            outcome: r.outcome,
            parcels: r.parcels,
            unusable: r.unusable,
            skipped: r.skipped,
            droppedNoPolygon: r.droppedNoPolygon,
            archiveCached: r.archiveCached,
            jobRunId: r.jobRunId,
        },
    );
});

// ── cadastre-folder-map (#3333) ───────────────────────────────────────
//
// Walks the КАИС OpenData tree, paced, and records where each settlement's
// folder is, so a lookup or import reads one folder instead of walking the
// portal (which answers a burst with 403). Queued on demand by a lookup that
// finds the map missing or stale; retried with a long backoff, resuming past
// communes already listed. GLOBAL — no tenant axis. See `cadastre-folder-map.ts`.
executorRegistry.register('cadastre-folder-map', async (payload) => {
    const startedAt = new Date().toISOString();
    const startMs = performance.now();
    const { runCadastreFolderMap } = await import('./cadastre-folder-map');
    const r = await runCadastreFolderMap(payload);
    return makeResult(
        'cadastre-folder-map', startedAt, startMs,
        r.communes + r.skipped, r.communes, r.skipped,
        {
            communes: r.communes,
            skipped: r.skipped,
            emptyListings: r.emptyListings,
            settlements: r.settlements,
            completed: r.completed,
            jobRunId: r.jobRunId,
        },
    );
});

// RQ-9 — daily cross-tenant risk + portfolio snapshot.

// БАБХ farm-record — regenerate a location's current-season ДНЕВНИК into its
// Farm-records register when a field task auto-resolves. Fail-open: the job
// never throws (task completion is unaffected). See ./farm-record-pdf.
executorRegistry.register('farm-record-pdf', async (payload) => {
    const { runFarmRecordPdf } = await import('./farm-record-pdf');
    const { result } = await runFarmRecordPdf({
        tenantId: payload.tenantId,
        taskId: payload.taskId,
    });
    return result;
});
