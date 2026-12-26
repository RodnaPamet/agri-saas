'use client';

/**
 * Links this browser's push alerts to the person signed in on it.
 *
 * Renders nothing. In the root layout rather than the farm shell because a
 * browser belongs to a person, and the person who picks up a shared one may
 * never open the screen that carries the alerts switch. A browser with no
 * subscription makes no request. An unanswered attempt (offline, or an account
 * still held at the door) is repeated on the next navigation.
 */
import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';

import { syncWebPushDevice } from '@/lib/pwa/web-push-device';

export function PushSessionSync({ userId }: { userId: string | null }) {
    const pathname = usePathname();
    const syncedFor = useRef<string | null>(null);

    useEffect(() => {
        if (!userId || syncedFor.current === userId) return;
        void syncWebPushDevice().then((farms) => {
            if (farms) syncedFor.current = userId;
        });
    }, [userId, pathname]);

    return null;
}
