/**
 * What every long-lived stream owes before and while it is open.
 *
 * A stream is authenticated once and then runs for as long as the client holds
 * it, outside the per-request checks and outside the read tier. Two bounds
 * replace those: a slot, capped per PERSON across every stream route, and a
 * periodic look at the session, so one that was revoked does not go on
 * receiving. Both stream routes take them from here, so neither can have one
 * without the other.
 */
import type { NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';

import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { verifyAndTouchSession } from '@/lib/security/session-tracker';
import { acquireStreamSlot } from './stream-slots';

/**
 * #1991: "session re-check every 5 min".
 *
 * The same period as `TOUCH_INTERVAL_MS` inside `verifyAndTouchSession`, which
 * is not a coincidence worth leaving unremarked: that function bumps
 * `lastActiveAt` at most once per five minutes, so re-checking on this cadence
 * also keeps a long-lived stream's session marked active. A shorter period
 * would add reads without adding freshness, since the touch would be skipped.
 */
export const SESSION_RECHECK_MS = 5 * 60_000;

export interface StreamLease {
    /**
     * Start renewing the slot and re-checking the session. `close` is called
     * when the session turns out to be revoked. Returns the releaser.
     */
    hold: (close: () => void) => () => void;
}

/**
 * Take a lease, or null when the stream must not open: the session has no
 * lineage, or the person is at the cap. The caller answers 204 to both, which
 * `EventSource` does not retry.
 */
export async function acquireStreamLease(
    req: NextRequest,
    userId: string,
    heartbeatMs: number,
): Promise<StreamLease | null> {
    const token = await getToken({ req, secret: env.AUTH_SECRET });
    const sessionId = typeof token?.userSessionId === 'string' ? token.userSessionId : null;

    // A stream with no session lineage cannot be re-checked, so it would be
    // the one connection that outlives a revocation. Refused rather than
    // admitted unverifiable.
    if (!sessionId) {
        logger.warn('sse.no_session_lineage', { component: 'realtime' });
        return null;
    }

    // The person, not the membership — see `slotKey`.
    const acquired = await acquireStreamSlot(userId, crypto.randomUUID());
    if (!acquired.ok) return null;
    const { slot } = acquired;

    return {
        hold: (close) => {
            // Slot refresh rides the same cadence as the heartbeat, one tick
            // behind it, so a live stream always renews well inside the TTL.
            const refresh = setInterval(() => void slot.refresh(), heartbeatMs);

            const recheck = setInterval(() => {
                void verifyAndTouchSession(sessionId)
                    .then((result) => {
                        // `revoked` only. A `rowId` of null means no session
                        // row exists — a token minted before session tracking
                        // shipped — and that function deliberately reports it
                        // as NOT revoked "so we don't lock legacy users out".
                        // Treating a missing row as revoked here would close
                        // the streams of exactly those users, turning a
                        // documented leniency into a per-connection lockout.
                        if (!result.revoked) return;
                        logger.info('sse.session_revoked', {
                            component: 'realtime',
                            // Whether a row was found, because revoked-with-row
                            // and revoked-without are different stories and the
                            // second should not happen.
                            hadRow: result.rowId !== null,
                        });
                        close();
                    })
                    .catch((err) => {
                        // A failed re-check must not close a live stream: the
                        // database being briefly unreachable is not a
                        // revocation, and closing on it would turn a blip into
                        // every client reconnecting at once.
                        logger.warn('sse.session_recheck_failed', {
                            component: 'realtime',
                            error: err instanceof Error ? err.message : String(err),
                        });
                    });
            }, SESSION_RECHECK_MS);

            return () => {
                clearInterval(refresh);
                clearInterval(recheck);
                void slot.release();
            };
        },
    };
}
