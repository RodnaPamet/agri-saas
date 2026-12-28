'use client';

import { AppBadgeSync } from './AppBadgeSync';
import { WhatsNewSheet } from './WhatsNewSheet';

/**
 * The installed-app touches that live in the tenant shell (P11.5, #1202): the
 * icon badge and «Какво ново».
 *
 * The tenant app layout renders this ONLY when `pwa.app-integration` is on for
 * the person — resolved on the server, because there is no client flags hook
 * and adding one would be a second source of truth for a kill switch. So
 * switching the flag off removes both on the next navigation, and
 * `<AppBadgeSync>`'s unmount clears the icon.
 */
export function PwaIntegration({ userId, operator }: {
    userId: string;
    /** A machine operator opens none of the screens «Какво ново» is about. */
    operator: boolean;
}) {
    return (
        <>
            <AppBadgeSync />
            {operator ? null : <WhatsNewSheet userId={userId} />}
        </>
    );
}
