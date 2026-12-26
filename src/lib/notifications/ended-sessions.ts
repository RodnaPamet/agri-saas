/**
 * Push follows the session that registered the device.
 *
 * Shared by both transports, so a phone and a browser cannot come to disagree
 * about what "signed out" means. A device unregisters itself on «Изход», but
 * not when its session was revoked from another device, or when it was signed
 * out with no signal. The session row is what every one of those paths does
 * write, so it decides here.
 *
 * "Ended" is revoked or gone. A PHONE's session that merely passed its idle date
 * is NOT ended: that is a device nobody opened for a while, still its owner's,
 * and silence is not what they asked for. A row with no session link (older
 * than the link) is left alone until the device next opens the app, which
 * links it.
 *
 * ## A browser session the PRODUCT ended is paused, not removed
 *
 * A web session has a fixed length, so a browser in daily use is signed out by
 * `policy:expired` every two weeks, and the oldest one goes when the
 * concurrency cap is reached. Nobody asked for either. Such a browser receives
 * nothing while signed out, from the moment its date passes and not only once
 * the next request stamps the reason, but its row stays: when the same person signs in
 * there again, `syncWebPushDevice` moves it to the new session and the alerts
 * resume. Deleting it would switch them off without the person choosing that
 * or being told. After `SESSION_RETENTION_DAYS` signed out, the retention job
 * removes the session and the registration together, and the control then shows
 * alerts as off. If somebody ELSE signs in, the same sync removes the row.
 * An iPhone needs none of this: it registers again on every launch.
 */
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';

/**
 * Written by `session-tracker.ts`; ended by a rule rather than by a person.
 */
const PAUSING_REASONS = ['policy:expired', 'policy:concurrent-limit'] as const;

const isPausing = (reason: string | null) => (PAUSING_REASONS as readonly string[]).includes(reason ?? '');

/**
 * Drop the devices whose session has ended, and remove their rows.
 *
 * Privileged because `UserSession` is scoped to the farm the person signed in
 * against, which need not be the farm this send is about; the ids come from
 * the recipient's own rows and the query repeats the `userId`. A failed read
 * throws to the caller, which reports a retry rather than sending unchecked.
 */
export async function withoutEndedSessions<T extends { userSessionId?: string | null }>(
    userId: string,
    platform: 'IOS' | 'WEB',
    rows: T[],
): Promise<T[]> {
    const linked = [...new Set(rows.flatMap((r) => (r.userSessionId ? [r.userSessionId] : [])))];
    if (linked.length === 0) return rows;

    const known = await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
        db.userSession.findMany({
            where: { userId, sessionId: { in: linked } },
            select: { sessionId: true, revokedAt: true, revokedReason: true, expiresAt: true },
            take: linked.length,
        }),
    );
    const now = Date.now();
    const idsOf = (keep: (s: (typeof known)[number]) => boolean) =>
        new Set(known.filter(keep).map((s) => s.sessionId));
    const outOfDate = (s: (typeof known)[number]) => platform === 'WEB' && s.expiresAt.getTime() <= now;
    const liveIds = idsOf((s) => !s.revokedAt && !outOfDate(s));
    const pausedIds = idsOf((s) =>
        s.revokedAt ? platform === 'WEB' && isPausing(s.revokedReason) : outOfDate(s),
    );
    const ended = linked.filter((id) => !liveIds.has(id) && !pausedIds.has(id));

    if (ended.length > 0) {
        const component = platform === 'IOS' ? 'apns' : 'web-push';
        try {
            // By session, never by row id alone: the person may be signing in
            // again on that device right now, which moves the row to the new
            // session.
            const removed = await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
                db.pushSubscription.deleteMany({
                    where: { userId, platform, userSessionId: { in: ended } },
                }),
            );
            logger.info(`${component}.removed_signed_out_devices`, {
                component,
                sessions: ended.length,
                rowsRemoved: removed.count,
            });
        } catch (err) {
            // They are skipped below either way; the next send tries again.
            logger.warn(`${component}.prune_failed`, {
                component,
                scope: 'ended-session',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    return rows.filter((r) => !r.userSessionId || liveIds.has(r.userSessionId));
}
