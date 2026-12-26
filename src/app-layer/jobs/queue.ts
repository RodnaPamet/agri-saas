/**
 * Job Queue — BullMQ Queue Abstraction
 *
 * Provides a type-safe enqueue interface for all async jobs.
 * Uses the shared Redis helper from `@/lib/redis` and the typed
 * job contracts from `./types`.
 *
 * Architecture:
 *   - Single BullMQ Queue instance (singleton, HMR-safe)
 *   - Type-safe `enqueue<T>(name, payload, options?)` function
 *   - Default retry/backoff from JOB_DEFAULTS
 *   - Jobs are serialized as JSON into Redis by BullMQ
 *
 * Usage:
 *   import { enqueue } from '@/app-layer/jobs/queue';
 *   await enqueue('health-check', { enqueuedAt: new Date().toISOString() });
 *   await enqueue('automation-runner', { tenantId: 'xyz', dryRun: false });
 *
 * @module app-layer/jobs/queue
 */
import { Queue, type JobsOptions, type ConnectionOptions } from 'bullmq';
import { createRedisClient } from '@/lib/redis';
import {
    QUEUE_NAME,
    SOIL_QUEUE_NAME,
    PUSH_QUEUE_NAME,
    PUSH_QUEUE_JOBS,
    SOIL_QUEUE_JOBS,
    CADASTRE_LOOKUP_QUEUE_NAME,
    CADASTRE_LOOKUP_QUEUE_JOBS,
    JOB_DEFAULTS,
    type JobName,
    type JobPayload,
} from './types';
import { logger } from '@/lib/observability/logger';

// ─── Singleton queues (survive HMR) ───

const globalForQueue = globalThis as unknown as {
    __bullmq_queue?: Queue;
    __bullmq_soil_queue?: Queue;
    __bullmq_push_queue?: Queue;
    __bullmq_cadastre_lookup_queue?: Queue;
};

/**
 * Returns the shared BullMQ Queue instance.
 * Creates one lazily on first call.
 *
 * NOTE: Uses `createRedisClient()` (not the singleton) because
 * BullMQ manages its own connection lifecycle.
 */
export function getQueue(): Queue {
    if (!globalForQueue.__bullmq_queue) {
        const connection = createRedisClient();

        globalForQueue.__bullmq_queue = new Queue(QUEUE_NAME, {
            // `connection` is an ioredis@5.11 instance; bullmq bundles
            // its own (exact-pinned) ioredis@5.10 types, so the two
            // `Redis` type copies diverge on the `Connector` property
            // even though the runtime API is identical and bullmq uses
            // the instance we pass. Cast across the duplicate-type gap.
            connection: connection as ConnectionOptions,
            defaultJobOptions: {
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 },
                removeOnComplete: 500,
                removeOnFail: 1000,
            },
        });

        logger.info('BullMQ queue initialized', {
            component: 'queue',
            queueName: QUEUE_NAME,
        });
    }

    return globalForQueue.__bullmq_queue;
}

/**
 * Returns the shared BullMQ Queue for push delivery — P7.4 (#1993).
 *
 * Separate queue so its Worker carries an independent limiter: a fan-out on
 * the main queue would consume its `max: 50 / 60s` budget and starve every
 * other job type, `process-outbox` included. Same Redis connection lifecycle
 * as `getQueue`.
 *
 * `attempts` and `backoff` here are the queue-level DEFAULT; `enqueue()`
 * overrides them per job from `JOB_DEFAULTS['push-send']`, which is where the
 * reasoning for 3-and-5s lives. They are set anyway rather than left to
 * BullMQ's own default of one attempt, so a job added by any other path is
 * still retried.
 */
export function getPushQueue(): Queue {
    if (!globalForQueue.__bullmq_push_queue) {
        const connection = createRedisClient();
        globalForQueue.__bullmq_push_queue = new Queue(PUSH_QUEUE_NAME, {
            connection: connection as ConnectionOptions,
            defaultJobOptions: {
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 },
                removeOnComplete: 100,
                removeOnFail: 500,
            },
        });
        logger.info('BullMQ push queue initialized', {
            component: 'queue',
            queueName: PUSH_QUEUE_NAME,
        });
    }
    return globalForQueue.__bullmq_push_queue;
}

/**
 * Returns the shared BullMQ Queue for soil-fetch jobs. Separate queue so the
 * worker can rate-limit soil provider calls (5/min) independently of every
 * other job. Same Redis connection lifecycle as `getQueue`.
 */
export function getSoilQueue(): Queue {
    if (!globalForQueue.__bullmq_soil_queue) {
        const connection = createRedisClient();
        globalForQueue.__bullmq_soil_queue = new Queue(SOIL_QUEUE_NAME, {
            connection: connection as ConnectionOptions,
            defaultJobOptions: {
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 },
                removeOnComplete: 500,
                removeOnFail: 1000,
            },
        });
        logger.info('BullMQ soil queue initialized', {
            component: 'queue',
            queueName: SOIL_QUEUE_NAME,
        });
    }
    return globalForQueue.__bullmq_soil_queue;
}

/**
 * Returns the shared BullMQ Queue for the cadastre lookup's index job (#3307).
 * Separate queue so its Worker's concurrency bounds the КАИС directory walks
 * running at once and keeps them off the main worker's slots — see
 * `CADASTRE_LOOKUP_QUEUE_NAME`. Same Redis connection lifecycle as `getQueue`.
 */
export function getCadastreLookupQueue(): Queue {
    if (!globalForQueue.__bullmq_cadastre_lookup_queue) {
        const connection = createRedisClient();
        globalForQueue.__bullmq_cadastre_lookup_queue = new Queue(CADASTRE_LOOKUP_QUEUE_NAME, {
            connection: connection as ConnectionOptions,
            defaultJobOptions: {
                attempts: 1,
                removeOnComplete: 100,
                removeOnFail: 200,
            },
        });
        logger.info('BullMQ cadastre lookup queue initialized', {
            component: 'queue',
            queueName: CADASTRE_LOOKUP_QUEUE_NAME,
        });
    }
    return globalForQueue.__bullmq_cadastre_lookup_queue;
}

/** The queue a job name runs on — one dedicated queue per set, else the main one. */
function queueFor(name: JobName): Queue {
    if (PUSH_QUEUE_JOBS.has(name)) return getPushQueue();
    if (SOIL_QUEUE_JOBS.has(name)) return getSoilQueue();
    if (CADASTRE_LOOKUP_QUEUE_JOBS.has(name)) return getCadastreLookupQueue();
    return getQueue();
}

/**
 * Build a BullMQ custom `jobId`. Lives in `./job-id` and is re-exported here.
 * It has its own module because 35 suites mock this one with `enqueue` alone,
 * and a helper defined here would be `undefined` under every one of them.
 */
export { jobIdFor } from './job-id';

/**
 * Enqueue a typed job.
 *
 * @param name — job name (must be a key of JobPayloadMap)
 * @param payload — typed payload (must match the job's payload type)
 * @param options — optional BullMQ job options (overrides defaults)
 * @returns the BullMQ Job instance
 *
 * @example
 *   await enqueue('health-check', { enqueuedAt: new Date().toISOString() });
 *   await enqueue('automation-runner', { tenantId: 'abc' }, { priority: 1 });
 */
export async function enqueue<T extends JobName>(
    name: T,
    payload: JobPayload<T>,
    options?: Partial<JobsOptions>,
) {
    // Routing by job name, the mechanism the soil queue introduced (`queueFor`).
    const queue = queueFor(name);
    const defaults = JOB_DEFAULTS[name];

    // Refused HERE, with the job's name, rather than by BullMQ's bare `Custom
    // Id cannot contain :`, which names neither the job nor the id. BullMQ
    // accepts a three-part colon id, but that is an accident of its
    // repeatable-job compatibility, so this refuses every colon. Build ids
    // with `jobIdFor`.
    if (typeof options?.jobId === 'string' && options.jobId.includes(':')) {
        throw new Error(
            `enqueue(${name}): jobId ${JSON.stringify(options.jobId)} contains ':' — build it with jobIdFor()`,
        );
    }

    const job = await queue.add(name, payload, {
        attempts: defaults.attempts,
        backoff: defaults.backoff,
        removeOnComplete: defaults.removeOnComplete,
        removeOnFail: defaults.removeOnFail,
        ...options,
    });

    logger.info('job enqueued', {
        component: 'queue',
        jobName: name,
        jobId: job.id,
    });

    return job;
}

/**
 * Close the queue connection (for graceful shutdown).
 */
export async function closeQueue(): Promise<void> {
    if (globalForQueue.__bullmq_queue) {
        await globalForQueue.__bullmq_queue.close();
        globalForQueue.__bullmq_queue = undefined;
        logger.info('BullMQ queue closed', { component: 'queue' });
    }
    if (globalForQueue.__bullmq_soil_queue) {
        await globalForQueue.__bullmq_soil_queue.close();
        globalForQueue.__bullmq_soil_queue = undefined;
        logger.info('BullMQ soil queue closed', { component: 'queue' });
    }
    if (globalForQueue.__bullmq_cadastre_lookup_queue) {
        await globalForQueue.__bullmq_cadastre_lookup_queue.close();
        globalForQueue.__bullmq_cadastre_lookup_queue = undefined;
        logger.info('BullMQ cadastre lookup queue closed', { component: 'queue' });
    }
}
