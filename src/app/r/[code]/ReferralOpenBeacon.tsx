'use client';

import { useEffect } from 'react';

/**
 * Tells the server the referral page was opened by a browser — P10.5.
 *
 * A script rather than a server-side count on render, because a link posted in
 * a Viber group is fetched by Viber's link-preview crawler for every phone that
 * draws the preview, and that crawler runs no script. Fire-and-forget: the
 * page reads nothing back, so a failure changes nothing anybody sees.
 */
export function ReferralOpenBeacon({ code }: { code: string }) {
    useEffect(() => {
        void fetch('/api/public/referrals/open', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
            credentials: 'same-origin',
            keepalive: true,
        }).catch(() => undefined);
    }, [code]);
    return null;
}
