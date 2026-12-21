#!/usr/bin/env tsx
/**
 * BullMQ Scheduler — Register Repeatable Jobs
 *
 * Reads the schedule definitions from `src/app-layer/jobs/schedules.ts`
 * and registers them as BullMQ repeatable jobs. Idempotent: BullMQ
 * deduplicates repeatables by job name + cron pattern.
 *
 * Usage:
 *   npx tsx scripts/scheduler.ts                # register all schedules
 *   npx tsx scripts/scheduler.ts --list         # list current repeatables
 *   npx tsx scripts/scheduler.ts --clean        # remove all repeatables
 *
 * This script runs once and exits — it is NOT a long-running process.
 * The worker (`scripts/worker.ts`) is the long-running process that
 * picks up and processes the scheduled jobs.
 *
 * Typical deployment:
 *   1. npx tsx scripts/scheduler.ts     ← run once on deploy
 *   2. npx tsx scripts/worker.ts        ← run as daemon
 *
 * @module scripts/scheduler
 */
import 'dotenv/config';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import os from 'node:os';
import pino from 'pino';
import { QUEUE_NAME } from '../src/app-layer/jobs/types';
import { SCHEDULED_JOBS, ALL_SCHEDULE_NAMES } from '../src/app-layer/jobs/schedules';
import { schedulersToRemove } from '../src/app-layer/jobs/schedule-reconcile';
import { assertProductionEncryptionReady } from '../src/lib/security/startup-gate';

// ─── Logger ───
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

// ─── Redis ───

const REDIS_URL = process.env.REDIS_URL;
if (!REDIS_URL) {
    log.fatal('REDIS_URL is not set. Cannot register schedules.');
    process.exit(1);
}

async function main() {
    // ─── GAP-03: production encryption-key fail-fast ───────────────
    //
    // The scheduler is short-lived (runs once on deploy, exits) and does
    // not itself decrypt any column — it only registers BullMQ repeatable
    // jobs. But it shares the prod-deploy pipeline with the long-running
    // worker, so a missing or bad key here is a strong signal that the
    // worker will fail too. Refusing to register schedules in that state
    // surfaces the misconfiguration on the deploy that introduces it, not
    // three jobs later.
    //
    // AWAITED, and that is the fix (#698). This ran in a non-awaited async
    // IIFE at module scope, so `main()` had already logged "registering
    // repeatable jobs" before the refusal printed.
    await assertProductionEncryptionReady(log, process.env);

    const args = process.argv.slice(2);
    const listOnly = args.includes('--list');
    const cleanAll = args.includes('--clean');

    const connection = new Redis(REDIS_URL!, {
        maxRetriesPerRequest: null,
        connectTimeout: 10000,
    });

    const queue = new Queue(QUEUE_NAME, { connection });

    try {
        if (listOnly) {
            await listRepeatables(queue);
            return;
        }

        if (cleanAll) {
            await removeAll(queue);
            return;
        }

        await registerAll(queue);
        await reconcile(queue);
    } finally {
        await queue.close();
        await connection.quit();
    }
}

async function registerAll(queue: Queue): Promise<void> {
    log.info({ count: SCHEDULED_JOBS.length }, 'registering repeatable jobs');

    for (const schedule of SCHEDULED_JOBS) {
        // BullMQ upserts repeatables — if the same name+pattern exists, it's a no-op
        // An entry's `tz` (or the legacy `options.tz`) is passed into
        // the BullMQ repeat options so the cron `pattern` is evaluated
        // in that zone — task-due-notification fires at 08:00 local.
        const tz = schedule.tz ?? schedule.options?.tz;
        await queue.upsertJobScheduler(
            schedule.name,
            {
                pattern: schedule.pattern,
                ...(tz ? { tz } : {}),
                ...(schedule.options?.limit ? { limit: schedule.options.limit } : {}),
            },
            {
                name: schedule.name,
                data: schedule.defaultPayload,
            },
        );

        log.info({
            jobName: schedule.name,
            pattern: schedule.pattern,
            ...(tz ? { tz } : {}),
            description: schedule.description,
        }, 'repeatable registered');
    }

    log.info('all schedules registered ✓');
}

/**
 * Remove schedulers Redis holds that the code no longer defines.
 *
 * Runs on the DEPLOY path, right after `registerAll` — that is the whole point
 * of #803: `--clean` existed but the deploy command never passes it, so a
 * schedule deleted from the code kept firing forever.
 *
 * Keyed on ALL_SCHEDULE_NAMES, never SCHEDULED_JOBS. The latter omits
 * key-gated entries when their API key is absent, so reconciling against it
 * would delete `market-prices-barchart`, `news-event-extraction` and
 * `support-scheme-extraction` the first time this runs with a rotated key.
 */
async function reconcile(queue: Queue): Promise<void> {
    const existing = await queue.getJobSchedulers();
    const orphans = schedulersToRemove(
        existing.map(s => s.name),
        ALL_SCHEDULE_NAMES,
    );

    if (orphans.length === 0) {
        log.info({ registered: existing.length }, 'reconcile: no orphaned schedulers');
        return;
    }

    log.info({ count: orphans.length, names: orphans }, 'reconcile: removing orphaned schedulers');
    for (const name of orphans) {
        await queue.removeJobScheduler(name);
        // One line per removal, at INFO. A wrong removal has to be
        // diagnosable after the fact rather than inferred from an absence.
        log.info({ name }, 'reconcile: removed orphaned scheduler');
    }
    log.info({ count: orphans.length }, 'reconcile complete ✓');
}

async function listRepeatables(queue: Queue): Promise<void> {
    const schedulers = await queue.getJobSchedulers();
    if (schedulers.length === 0) {
        log.info('no repeatable jobs registered');
        return;
    }

    log.info({ count: schedulers.length }, 'current repeatable jobs:');
    for (const s of schedulers) {
        log.info({
            name: s.name,
            pattern: s.pattern,
            next: s.next ? new Date(s.next).toISOString() : 'not set',
        }, 'repeatable');
    }
}

async function removeAll(queue: Queue): Promise<void> {
    const schedulers = await queue.getJobSchedulers();
    log.info({ count: schedulers.length }, 'removing all repeatable jobs');

    for (const s of schedulers) {
        await queue.removeJobScheduler(s.name ?? '');
        log.info({ name: s.name }, 'removed');
    }

    log.info('all repeatables removed ✓');
}

main().catch(async (err) => {
    log.fatal({ err }, 'scheduler failed');
    // P11.2 — a scheduler that fails registers no repeatables, and the worker
    // then idles with a green container (the `health-check` schedule is gone
    // too). Reported, then flushed before exit, because a process that exits
    // immediately drops whatever the SDK had not yet sent.
    const { initSentry, captureError, shutdownSentry } = await import(
        '../src/lib/observability/sentry'
    );
    initSentry('scheduler');
    captureError(err, { route: 'scheduler' });
    await shutdownSentry();
    process.exit(1);
});
