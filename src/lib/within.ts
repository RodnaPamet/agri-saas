/**
 * Wait for `work`, but at most `ms`; past that, throw. The work itself is not
 * cancelled and may still finish.
 *
 * For a queue write somebody is waiting on: with Redis down BullMQ's `add` can
 * stay pending for ever, so a `catch` around it never runs.
 */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`not finished within ${ms} ms`)), ms);
    });
    try {
        return await Promise.race([work, limit]);
    } finally {
        clearTimeout(timer);
    }
}
