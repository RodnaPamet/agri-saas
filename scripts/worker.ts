/**
 * BullMQ Worker — Standalone Process Entrypoint
 *
 * Processes async jobs from the `inflect-jobs` queue.
 * Runs independently of the Next.js web server.
 *
 * Usage:
 *   npx tsx scripts/worker.ts
 *   # or in production:
 *   node --import tsx scripts/worker.ts
 *
 * Architecture:
 *   - Creates its own Redis connection (not the app singleton)
 *   - Registers processors for each typed job name
 *   - Delegates to existing business logic functions (preserving observability)
 *   - Graceful shutdown on SIGTERM/SIGINT
 *   - Structured logging via Pino
 *
 * @module scripts/worker
 */
import 'dotenv/config';
import { Worker, Job } from 'bullmq';
import Redis from 'ioredis';
import os from 'node:os';
import pino from 'pino';
import { beat } from '../src/app-layer/jobs/worker-heartbeat';
import {
    QUEUE_NAME,
    SOIL_QUEUE_NAME,
    PUSH_QUEUE_NAME,
    CADASTRE_LOOKUP_QUEUE_NAME,
    type JobName,
} from '../src/app-layer/jobs/types';
import { assertProductionEncryptionReady } from '../src/lib/security/startup-gate';
import { initSentry, shutdownSentry } from '../src/lib/observability/sentry';
import { reportFinalFailure } from '../src/lib/observability/job-failure-report';

// ─── Standalone logger ───
//
// ## `requestId` is not decoration — it is what makes the line leave the VM
//
// `/etc/google-cloud-ops-agent/config.yaml` on `agrent` keeps only lines
// containing BOTH `requestId` and `msg`, and its own docblock explains why: a
// path filter cannot name "the app" because container log paths are keyed by
// container ID, which changes on every recreation, and without a content
// filter the VM would ship ~2.5M lines of pgbouncer/redis/caddy connection
// noise per rotation to gain 74 useful ones.
//
// `requestId` was chosen because `src/lib/observability/logger.ts` injects it
// unconditionally — but in its `log()` WRAPPER, per call, not on the pino
// instance. A second pino instance built here therefore emits neither field
// and every line it writes is dropped. Measured over the full 14-day Cloud
// Logging window on 2026-10-21, against a positive control:
//
//   job completed                 50 entries (query cap)  <- shared helper
//   processing job                 0
//   job processed successfully     0
//   worker shut down gracefully    0
//   registering repeatable jobs    0   <- scheduler.ts, same defect
//   all schedules registered       0
//
// So the lines describing what this process actually did were the ones being
// dropped, and an absent line reads as an absent event: #2091's question
// ("does the worker's graceful shutdown complete?") was unanswerable from
// outside the VM, and I drew the wrong conclusion from the silence twice
// before finding the cause (#2101).
//
// ## Why `base` restates pid and hostname
//
// pino's `base` REPLACES its default bindings rather than merging with them —
// measured, not assumed: `pino({ base: { requestId } })` emits
// `level,msg,requestId,time` where the default emits
// `hostname,level,msg,pid,time`. Omitting them here would fix the filter and
// silently change the shape of every line this process writes.

const log = pino({
    level: process.env.LOG_LEVEL || 'info',
    base: { pid: process.pid, hostname: os.hostname(), requestId: 'unknown' },
    transport: process.env.NODE_ENV !== 'production'
        ? { target: 'pino-pretty', options: { colorize: true, ignore: 'pid,hostname', translateTime: 'HH:MM:ss.l' } }
        : undefined,
});

// ─── Redis connection ───

const REDIS_URL = process.env.REDIS_URL;
if (!REDIS_URL) {
    log.fatal('REDIS_URL is not set. Cannot start worker.');
    process.exit(1);
}

function createWorkerConnection(): Redis {
    return new Redis(REDIS_URL!, {
        maxRetriesPerRequest: null,
        enableReadyCheck: true,
        connectTimeout: 10000,
        connectionName: 'inflect-worker',
    });
}

// ═══════════════════════════════════════════════════════════════════
// Job Processing — Executor Registry Delegation
//
// All job dispatch is handled by the executor registry in the
// app-layer. The worker simply delegates to it. Adding a new job
// only requires registering it in executor-registry.ts — no
// worker changes needed.
//
// The registry is imported lazily (dynamic import) so that Prisma
// and other heavy modules are only loaded when the first job runs.
// ═══════════════════════════════════════════════════════════════════

// ─── Worker Bootstrap ───

/**
 * Swap the mailer to SMTP, and install the RLS observability tripwire.
 *
 * AWAITED before any Worker is constructed (#698). This was a non-awaited
 * async IIFE, so a job could be claimed before it finished — and that matters
 * for correctness, not just tidiness: without `initMailerFromEnv` the worker
 * is still on the console sink, and the notification outbox + digests it runs
 * "send" mail that never leaves.
 *
 * It used to install the automation bus dispatcher too, which was the other
 * half of the #698 race; that bus went with «Процеси».
 *
 * (`installRlsTripwire` is a documented no-op kept for call-site compatibility,
 * so nothing isolation-critical was ever in this race — checked, not assumed.)
 */
async function bootstrapWorkerRuntime(): Promise<void> {
    // P11.2 — Sentry was never initialised in this process. `runJob` calls
    // `captureError` on every job failure, and `captureError` returns early
    // while uninitialised, so every background failure since Sentry was wired
    // went NOWHERE while the web tier's errors were reported. A no-op without
    // `SENTRY_DSN`, exactly as on the web. First, so a failure in the rest of
    // the bootstrap is itself reportable.
    initSentry('worker');
    const { installRlsTripwire } = await import(
        '../src/lib/db/rls-middleware'
    );
    const { prisma } = await import('../src/lib/prisma');
    installRlsTripwire(prisma);
    const { initMailerFromEnv } = await import('../src/lib/mailer');
    initMailerFromEnv();
    log.info('RLS tripwire + mailer installed');
}

let connection: Redis;

// Shared processor — dispatches to the executor registry. Reused by both the
// main worker and the dedicated soil worker (they differ only in the queue
// they drain and their rate limiter).
async function processJob(job: Job) {
    const jobName = job.name as JobName;

    // Lazy-import the executor registry on first job
    const { executorRegistry } = await import('../src/app-layer/jobs/executor-registry');

    if (!executorRegistry.has(jobName)) {
        log.warn({ jobName, jobId: job.id }, 'no executor registered for job — skipping');
        return { skipped: true, reason: `no executor for "${jobName}"` };
    }

    const startTime = performance.now();

    // Field NAMES only: a payload can carry a message body or an address, and
    // this line is kept in the container log for every job.
    log.info({ jobName, jobId: job.id, payloadKeys: Object.keys(job.data ?? {}) }, 'processing job');

    // GAP-22: forward the BullMQ Job's progress channel so
    // executors that report mid-run progress (currently
    // tenant-dek-rotation) surface it via `GET .../?jobId=…`
    // without depending on bullmq from the executor side.
    const result = await executorRegistry.execute(jobName, job.data, {
        updateProgress: (p) => job.updateProgress(p as object | number),
    });
    const durationMs = Math.round(performance.now() - startTime);

    if (!result.success) {
        log.error({
            jobName,
            jobId: job.id,
            attemptsMade: job.attemptsMade,
            durationMs,
            errorMessage: result.errorMessage,
            errorCode: result.errorCode,
        }, 'job processing failed');

        // #1447 — stamp the failure's CODE where the poll route can read it.
        //
        // BullMQ stores exactly one thing about a failure: `err.message`, as
        // `failedReason`. There is no second field, and the throw below is
        // what produces it — so a code has to travel another way.
        //
        // It is NOT encoded into the message. A structured prefix or embedded
        // JSON inside `failedReason` would be a wire format invented inside a
        // string, parsed forever by every client, and indistinguishable from a
        // message that happens to start with the same characters.
        //
        // `job.data` is the channel instead: the poll routes already read it
        // (that is where the tenant pin comes from), so there is no new
        // storage and no schema change. The spread preserves the payload —
        // nothing in the tree validates a job payload strictly, and every
        // reader picks named fields, so the extra key is inert on a retry.
        //
        // Best-effort by construction: a Redis hiccup here must not replace a
        // real import failure with a BullMQ write error, which would lose the
        // very message this code is meant to accompany.
        if (result.errorCode) {
            try {
                const { withFailureStamp } = await import('../src/app-layer/jobs/failure-stamp');
                await job.updateData(
                    withFailureStamp(job.data, {
                        code: result.errorCode,
                        params: result.errorParams,
                    }),
                );
            } catch (stampError) {
                log.warn({
                    jobName,
                    jobId: job.id,
                    errorCode: result.errorCode,
                    error: stampError instanceof Error ? stampError.message : String(stampError),
                }, 'could not stamp failure code onto job data — failedReason still carries the message');
            }
        }

        throw new Error(result.errorMessage || `Job "${jobName}" failed`);
    }

    log.info({
        jobName,
        jobId: job.id,
        attemptsMade: job.attemptsMade,
        durationMs,
        itemsScanned: result.itemsScanned,
        itemsActioned: result.itemsActioned,
    }, 'job processed successfully');

    return result;
}

let worker: Worker;
let soilWorker: Worker;
let pushWorker: Worker | undefined;
let cadastreLookupWorker: Worker | undefined;

/**
 * Construct both workers and attach their event handlers.
 *
 * Called only from `main()`, only AFTER the startup gate and the runtime
 * bootstrap have resolved. Constructing a `Worker` is what subscribes to the
 * queue, so this is the exact line that must not run early (#698).
 */
function startWorkers(): void {
    worker = new Worker(
        QUEUE_NAME,
        processJob,
        {
            connection,
            concurrency: 5,
            limiter: {
                max: 50,
                duration: 60000,
            },
        },
    );

    // Dedicated soil-fetch worker — its own queue + a 5/min limiter so we
    // honour the SoilGrids beta REST fair-use budget without throttling
    // other jobs.
    soilWorker = new Worker(
        SOIL_QUEUE_NAME,
        processJob,
        {
            connection: createWorkerConnection(),
            concurrency: 2,
            limiter: {
                max: 5,
                duration: 60000,
            },
        },
    );

    // Dedicated push worker — P7.4 (#1993). Its own queue and limiter so a
    // fan-out cannot consume the main worker's 50/min budget and starve every
    // other job type, `process-outbox` (the email path) included.
    //
    // Higher concurrency than soil and a looser limiter, because the
    // constraint is different in kind: soil's 5/min mirrors an external
    // fair-use budget, while APNs and the Web Push services expect sustained
    // traffic and signal overload per-request (429) rather than by contract.
    // So this limiter exists to bound what we take from Redis and the event
    // loop, not to respect a quota — 120/min at concurrency 10 is comfortably
    // above any volume this product produces today and still a ceiling.
    pushWorker = new Worker(
        PUSH_QUEUE_NAME,
        processJob,
        {
            connection: createWorkerConnection(),
            concurrency: 10,
            limiter: {
                max: 120,
                duration: 60000,
            },
        },
    );

    // Dedicated cadastre lookup worker (#3307). Its concurrency is the bound
    // on КАИС OpenData directory walks running at once — it must equal
    // `CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT` (lib/cadastre/lookup-index.ts;
    // tests/guards/cadastre-lookup-has-its-own-queue.test.ts holds the two
    // together). A walk is minutes of sequential reads, so on the main worker
    // it would hold slots the outbox (email) needs; here it cannot, and a slow
    // portal cannot raise the number of walks either. No limiter: the walks
    // are long, not frequent, and concurrency is the constraint that matters.
    cadastreLookupWorker = new Worker(
        CADASTRE_LOOKUP_QUEUE_NAME,
        processJob,
        {
            connection: createWorkerConnection(),
            concurrency: 3,
        },
    );

    attachWorkerEvents();
}

// ─── Worker Events ───

function attachWorkerEvents(): void {

worker.on('ready', () => {
    log.info({
        queueName: QUEUE_NAME,
        note: 'Dispatch via executor-registry (lazy-loaded on first job)',
    }, 'worker ready — listening for jobs');
});

soilWorker.on('ready', () => {
    log.info({ queueName: SOIL_QUEUE_NAME, note: 'rate-limited 5/min' }, 'soil worker ready');
});
soilWorker.on('failed', (job, error) => {
    reportFinalFailure(SOIL_QUEUE_NAME, job, error);
    log.error({ jobName: job?.name, jobId: job?.id, err: error }, 'soil job failed');
});
soilWorker.on('error', (error) => {
    log.error({ err: error }, 'soil worker error');
});

pushWorker?.on('ready', () => {
    log.info({ queueName: PUSH_QUEUE_NAME, note: 'rate-limited 120/min, concurrency 10' }, 'push worker ready');
});
pushWorker?.on('failed', (job, error) => {
    reportFinalFailure(PUSH_QUEUE_NAME, job, error);
    log.error({ jobName: job?.name, jobId: job?.id, err: error }, 'push job failed');
});
pushWorker?.on('error', (error) => {
    log.error({ err: error }, 'push worker error');
});

cadastreLookupWorker?.on('ready', () => {
    log.info({ queueName: CADASTRE_LOOKUP_QUEUE_NAME, note: 'concurrency 3' }, 'cadastre lookup worker ready');
});
cadastreLookupWorker?.on('failed', (job, error) => {
    reportFinalFailure(CADASTRE_LOOKUP_QUEUE_NAME, job, error);
    log.error({ jobName: job?.name, jobId: job?.id, err: error }, 'cadastre lookup job failed');
});
cadastreLookupWorker?.on('error', (error) => {
    log.error({ err: error }, 'cadastre lookup worker error');
});

// The heartbeat, written from a BullMQ event rather than a timer — a
// setInterval keeps ticking through a severed Redis connection and would
// report a wedged worker as healthy (#809). Reaching this line means the
// worker pulled a job, ran it and came back.
worker.on('completed', () => {
    void beat(connection);
});
soilWorker.on('completed', () => {
    void beat(connection);
});

worker.on('failed', (job, error) => {
    reportFinalFailure(QUEUE_NAME, job, error);
    log.error({
        jobName: job?.name,
        jobId: job?.id,
        attemptsMade: job?.attemptsMade,
        err: error instanceof Error ? { name: error.name, message: error.message } : String(error),
    }, 'job failed (BullMQ event)');
});

worker.on('stalled', (jobId) => {
    log.warn({ jobId }, 'job stalled — will be retried');
});

worker.on('error', (error) => {
    log.error({
        err: error instanceof Error ? { name: error.name, message: error.message } : String(error),
    }, 'worker error');
});

}

// ─── Graceful Shutdown ───

async function shutdown(signal: string) {
    log.info({ signal }, 'shutdown signal received — closing worker');

    try {
        // Optional-chained: a SIGTERM can arrive while `main()` is still in
        // the startup gate, before either worker exists. Before #698 these
        // were constructed at module scope so they were always defined by the
        // time a handler could fire; now they are not, and a shutdown that
        // threw here would exit 1 on an orderly stop.
        await Promise.all([worker?.close(), soilWorker?.close(), pushWorker?.close(), cadastreLookupWorker?.close()]);
        await connection?.quit();
        // Flush queued Sentry events inside the container's grace period;
        // bounded, and a no-op when Sentry was never configured.
        await shutdownSentry();
        log.info('worker shut down gracefully');
        process.exit(0);
    } catch (error) {
        log.error({ err: error }, 'error during shutdown');
        process.exit(1);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/**
 * Startup, in the order the checks are meant to happen (#698).
 *
 * Nothing below the gate runs on a process that cannot encrypt at rest, and
 * nothing subscribes to a queue before the runtime is wired. Previously all
 * three of these raced: two non-awaited async IIFEs against a module body that
 * constructed both Workers synchronously.
 */
async function main(): Promise<void> {
    await assertProductionEncryptionReady(log, process.env);
    log.info(
        { queueName: QUEUE_NAME, redisUrl: REDIS_URL!.replace(/\/\/.*@/, '//***@') },
        'starting worker',
    );
    await bootstrapWorkerRuntime();
    connection = createWorkerConnection();
    startWorkers();
    log.info('worker process started — press Ctrl+C to stop');
}

main().catch((err) => {
    log.fatal({ err }, 'worker failed to start');
    process.exit(1);
});
