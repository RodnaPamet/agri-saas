import { createHash } from 'node:crypto';

/**
 * Build a BullMQ custom `jobId` from parts. The ONLY way a caller should name
 * a job.
 *
 * ## Why this exists
 *
 * BullMQ 6 refuses a custom id containing `:` unless it splits into exactly
 * three parts (`Custom Id cannot contain :`, `Job.validateOptions`). Several
 * call sites built ids as colon-joined templates, so:
 *
 * - every farm notification deferred by quiet hours threw at the deferral
 *   step. `push-summary:${tenantId}:${userId}:${nightKey}` is four parts,
 *   so there was no push and no 06:00 summary.
 * - every webhook-triggered pull was never queued. `sync-pull:…` was five
 *   parts.
 * - `person-push-summary:${userId}:${nightKey}` worked only because it
 *   happened to be three parts.
 *
 * ## The shape
 *
 * `kind/part/part…`. A part that is a plain token (`[A-Za-z0-9._-]`, at most
 * 64 characters) is kept as it is, so ids stay readable in a queue
 * dashboard. Any other part becomes `~` plus 32 hex of its SHA-256. That
 * covers a remote id from SharePoint or Drive, which may contain `:` or
 * `/` or be very long. `~` and `/` never occur in a kept part, so two
 * different part lists cannot produce the same id.
 *
 * Deduplication is the reason these ids exist. BullMQ refuses a second job
 * with the same id, so the id must be a pure function of the parts. It is.
 */
const PLAIN_JOB_ID_PART = /^[A-Za-z0-9._-]{1,64}$/;

export function jobIdFor(kind: string, ...parts: readonly string[]): string {
    if (!PLAIN_JOB_ID_PART.test(kind)) {
        throw new Error(`jobIdFor: kind must be a plain token, got ${JSON.stringify(kind)}`);
    }
    const encoded = parts.map((p) =>
        PLAIN_JOB_ID_PART.test(p)
            ? p
            : `~${createHash('sha256').update(p).digest('hex').slice(0, 32)}`,
    );
    return [kind, ...encoded].join('/');
}
