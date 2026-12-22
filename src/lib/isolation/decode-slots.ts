/**
 * How many expensive decodes of uploaded files may run at once, per process.
 *
 * A small file can be costly to decode: an 87 KB image at the pixel ceiling
 * took about 3 CPU-seconds and half a gigabyte, and a PDF or KML parse is
 * allowed several hundred megabytes. A rate limit bounds how many one PERSON
 * may start in an hour; it does not bound how many arrive together, and the
 * containers have 1.5 CPUs and at most 2 GB. So the decoders share this queue,
 * and a burst waits instead of running side by side.
 *
 * Two, not one, so a slow document does not hold up every photograph.
 *
 * ## One slot per person
 *
 * Two slots protect nobody if one person's files can hold both. The person is
 * read from the request context, which every ctx resolver fills in, so no call
 * site has to pass it. Work with no person (a script, a system job) is bounded
 * by the pool alone.
 *
 * First come, first served among those who may run: a waiter whose person is
 * already decoding is passed over, not waited for.
 *
 * ## A request waits a bounded time, a job does not
 *
 * A request that waits for ever holds a connection, the file's bytes and the
 * person's patience, and the client gives up without being told why. It is
 * refused as busy instead, and `Retry-After` says when to come back. A
 * background job has nobody waiting on the line and its whole import would
 * fail, so it stays in the queue. Every request has a context, so work without
 * one is background work that was not wrapped in `runJob`, and waits too.
 *
 * Never take a slot while holding one (with one per person that would wait for
 * itself), and never inside a database transaction: the wait would hold a pool
 * connection. Take it OUTSIDE a `catch` that turns a decoder failure into
 * "unreadable file": a busy server is not the file's fault.
 */
import { ServerBusyError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { getRequestContext } from '@/lib/observability/context';

export const HEAVY_DECODE_SLOTS = 2;

/** One PDF may hold a slot for 20 s, so this outlasts the slowest single file. */
export const HEAVY_DECODE_WAIT_MS = 25_000;

/** What `Retry-After` says. Most decodes take well under a second. */
const BUSY_RETRY_AFTER_SECONDS = 15;

interface Waiter {
    readonly person: string | undefined;
    readonly grant: () => void;
}

let running = 0;
const decodingFor = new Set<string>();
const waiting: Waiter[] = [];

const mayRun = (person: string | undefined): boolean =>
    running < HEAVY_DECODE_SLOTS && !(person !== undefined && decodingFor.has(person));

function take(person: string | undefined): void {
    running += 1;
    if (person !== undefined) decodingFor.add(person);
}

function release(person: string | undefined): void {
    running -= 1;
    if (person !== undefined) decodingFor.delete(person);
    // The slot is taken here, on the waiter's behalf, so a newcomer cannot
    // slip in between the hand-over and the waiter running. More than one may
    // start: this person's release can free their own next file as well.
    for (let i = 0; i < waiting.length && running < HEAVY_DECODE_SLOTS; ) {
        if (mayRun(waiting[i].person)) {
            const [next] = waiting.splice(i, 1);
            take(next.person);
            next.grant();
        } else {
            i += 1;
        }
    }
}

function waitForSlot(person: string | undefined, deadlineMs: number | null): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const waiter: Waiter = {
            person,
            grant: () => {
                clearTimeout(timer);
                resolve();
            },
        };
        waiting.push(waiter);
        if (deadlineMs === null) return;
        timer = setTimeout(() => {
            waiting.splice(waiting.indexOf(waiter), 1);
            logger.warn('decode_slot.wait_expired', {
                component: 'decode-slots',
                waiting: waiting.length,
                // Whether the person was held up by their own earlier file or
                // by everybody else's: only the second is a capacity signal.
                behindOwnWork: person !== undefined && decodingFor.has(person),
            });
            reject(
                new ServerBusyError(
                    'The server is busy processing other files. Try again in a moment.',
                    BUSY_RETRY_AFTER_SECONDS,
                ),
            );
        }, deadlineMs);
    });
}

export async function withHeavyDecodeSlot<T>(work: () => Promise<T>): Promise<T> {
    const context = getRequestContext();
    const person = context?.userId;
    if (mayRun(person)) {
        take(person);
    } else {
        const isRequest = context !== undefined && !context.route?.startsWith('job:');
        await waitForSlot(person, isRequest ? HEAVY_DECODE_WAIT_MS : null);
    }
    try {
        return await work();
    } finally {
        release(person);
    }
}
