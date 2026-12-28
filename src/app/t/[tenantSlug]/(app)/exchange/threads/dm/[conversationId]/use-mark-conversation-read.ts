'use client';

import * as React from 'react';

import { apiPost } from '@/lib/api-client';

/**
 * Marks a direct conversation read while its newest message is really in front
 * of the person: on the screen, in a tab they are looking at.
 *
 * The other person is told «Видяно» from this (OD19), so it must not claim
 * more than happened. What is sent is the newest message's own `createdAt`,
 * never the device's clock: a message that arrives a moment later is not
 * covered by it, and a phone with a wrong clock says nothing false.
 *
 * Asked once per newest message, and once more when the state changes, because
 * nothing is recorded while a request waits for an answer. A failed ask is
 * forgotten, so the next poll tries again.
 */
export function useMarkConversationRead({
    path,
    state,
    newestAt,
    inView,
}: {
    /** The conversation's own route, or null while there is nothing to mark. */
    path: string | null;
    state: string | undefined;
    newestAt: string | null;
    inView: boolean;
}): void {
    const visible = React.useSyncExternalStore(onVisibility, isVisible, () => false);
    const marked = React.useRef<string | null>(null);
    // No dependency list on purpose: a failed ask is retried by the next
    // render, which a poll brings, and `marked` makes every other run a no-op.
    React.useEffect(() => {
        if (!path || !newestAt || !inView || !visible) return;
        const mine = `${path}|${state}|${newestAt}`;
        if (marked.current === mine) return;
        marked.current = mine;
        void apiPost(`${path}/read`, { readAt: newestAt }).catch(() => {
            // Said to nobody: the screen itself loaded.
            if (marked.current === mine) marked.current = null;
        });
    });
}

function onVisibility(changed: () => void): () => void {
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
}

function isVisible(): boolean {
    return !document.hidden;
}
