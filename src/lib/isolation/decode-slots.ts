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
 * First come, first served. Never take a slot while holding one, and never
 * inside a database transaction: the wait would hold a pool connection.
 */
export const HEAVY_DECODE_SLOTS = 2;

let running = 0;
const waiting: Array<() => void> = [];

export async function withHeavyDecodeSlot<T>(work: () => Promise<T>): Promise<T> {
    if (running < HEAVY_DECODE_SLOTS) {
        running += 1;
    } else {
        // The finishing holder hands its slot straight to this waiter, so
        // `running` is not touched and a newcomer cannot slip in between.
        await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
        return await work();
    } finally {
        const next = waiting.shift();
        if (next) next();
        else running -= 1;
    }
}
