/**
 * Report a BullMQ job that has run out of attempts to Sentry (P11.2).
 *
 * Only the FINAL failure: an attempt that will be retried is not yet an
 * incident, and reporting every attempt multiplies one fault by the retry
 * count. Most executors do not go through `runJob` (measured 2026-11-17: 38 of
 * 67), so until this their failures reached no error tracker at all. For the
 * ones that do, `runJob` already captured the same Error object and the SDK's
 * own dedupe drops the second capture.
 *
 * The queue and job NAME are a tag; the payload is never attached — it carries
 * tenant and person ids and, for push, displayed copy.
 *
 * Never throws: reporting must not take the worker down with it.
 */
import { captureError } from './sentry';

interface JobLike {
    name?: string;
    attemptsMade: number;
    opts?: { attempts?: number };
}

export function reportFinalFailure(
    queue: string,
    job: JobLike | undefined,
    error: unknown,
): void {
    try {
        const attempts = job?.opts?.attempts ?? 1;
        if (job && job.attemptsMade < attempts) return;
        captureError(error, { route: `job:${queue}:${job?.name ?? 'unknown'}` });
    } catch {
        // see the docblock
    }
}
