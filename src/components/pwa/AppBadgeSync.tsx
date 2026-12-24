'use client';

import { useCallback, useEffect } from 'react';
import { usePathname } from 'next/navigation';

import { reportBadgeSource, setAppBadgeEnabled } from '@/lib/pwa/app-badge';
import { useRealtime } from '@/lib/realtime/use-realtime';

/**
 * `<AppBadgeSync>` — keeps the home-screen icon's number current (P11.5).
 *
 * Mounted by the tenant app layout ONLY when `pwa.app-integration` is on for
 * the person, so this component's existence IS the gate: it switches badging
 * on when it mounts and off (clearing the icon) when it unmounts.
 *
 * It owns the MESSAGES source. The notifications source is the bell's, which
 * already fetches, polls and marks read; asking for the same list twice to
 * learn one number would double that traffic.
 *
 * ## Messages: the first page of the person's inbox
 *
 * `GET /api/social/inbox` is person-scoped and already carries `unread` per
 * row, across direct messages and Борса threads the person is party to — so
 * the badge needs no new route. It answers 404 while `social.direct-messages`
 * is off; that, and any other failure, reports NOTHING rather than zero, so a
 * failed fetch never claims "caught up" and never inflates either.
 *
 * Refreshed when it could have changed:
 *   - a `dm` frame on the SHARED realtime connection (no second socket), or
 *     that connection coming back, since a missed `dm` frame is not replayed;
 *   - a route change — reading a thread happens on a route, so leaving it is
 *     when its unread mark is gone, and that is how reading clears the badge;
 *   - the tab becoming visible again.
 * No poll of its own: the realtime frame and navigation cover it, and the
 * bell already polls on a cadence the server budget was sized for.
 */
const INBOX_PATH = '/api/social/inbox?limit=20';

export async function fetchUnreadConversations(): Promise<number | null> {
    try {
        const res = await fetch(INBOX_PATH, {
            credentials: 'same-origin',
            cache: 'no-store',
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { items?: { unread?: unknown }[] };
        if (!Array.isArray(body.items)) return null;
        return body.items.filter((i) => i.unread === true).length;
    } catch {
        return null;
    }
}

export function AppBadgeSync() {
    const pathname = usePathname();

    const refreshMessages = useCallback(async () => {
        const n = await fetchUnreadConversations();
        // `null` keeps whatever the source last said: an unreadable answer is
        // not evidence the person read anything.
        if (n !== null) reportBadgeSource('messages', n);
    }, []);

    useEffect(() => {
        setAppBadgeEnabled(true);
        return () => {
            reportBadgeSource('messages', null);
            setAppBadgeEnabled(false);
        };
    }, []);

    // Route change (and first mount).
    useEffect(() => {
        void refreshMessages();
    }, [pathname, refreshMessages]);

    useEffect(() => {
        const onVisibility = () => {
            if (!document.hidden) void refreshMessages();
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => document.removeEventListener('visibilitychange', onVisibility);
    }, [refreshMessages]);

    const onDm = useCallback(() => {
        void refreshMessages();
    }, [refreshMessages]);
    useRealtime('dm', onDm, onDm);

    return null;
}
