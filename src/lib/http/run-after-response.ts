/**
 * Do work once the response has been sent.
 *
 * For a route whose answer must not depend on what it found. An identical body
 * is not enough when one branch also talks to a mail server: the time the
 * caller waits then says which branch ran. Work handed to this helper starts
 * after the response, so every branch answers in the same time.
 *
 * `after()` rather than an un-awaited promise, because Next then keeps the
 * task attached to the request and waits for it on a graceful shutdown.
 *
 * It never throws and never rejects. By the time the task fails there is
 * nobody left to tell, so the failure is logged under `name` instead.
 */
import { after } from 'next/server';

import { logger } from '@/lib/observability/logger';

export function runAfterResponse(name: string, task: () => Promise<void>): void {
    const run = async () => {
        try {
            await task();
        } catch (err) {
            logger.warn('deferred work failed', {
                component: 'http',
                event: 'run_after_response_failed',
                task: name,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    };

    try {
        after(run);
    } catch {
        // `after` throws outside a Next request scope, which is how a handler
        // is called from a unit test. Start the work without waiting for it:
        // same contract, minus the shutdown guarantee.
        void run();
    }
}
