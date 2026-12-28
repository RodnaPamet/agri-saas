'use client';

import * as React from 'react';

import { apiPost } from '@/lib/api-client';

const RETRY_MS = 15_000;

/**
 * Marks a direct conversation read while its newest message is really in front
 * of the person: on the screen, in a tab they are looking at.
 *
 * The other person is told «Видяно» from this (OD19), so it must not claim
 * more than happened. What is sent is the newest message's own `createdAt`,
 * never the device's clock: a message that arrives a moment later is not
 * covered by it, and a phone with a wrong clock says nothing false.
 *
 * Asked once when the conversation is opened and once per message from the
 * OTHER person, never for each message sent. A failed ask is repeated on its
 * own clock: a poll that brings nothing new does not render the screen.
 */
export function useMarkConversationRead({
    path,
    newestAt,
    theirNewestAt,
    inView,
}: {
    /** The conversation's own route, or null while there is nothing to mark. */
    path: string | null;
    newestAt: string | null;
    theirNewestAt: string | null;
    inView: boolean;
}): void {
    const visible = React.useSyncExternalStore(onVisibility, isVisible, () => false);
    const retry = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const marked = React.useRef<string | null>(null);
    const [attempt, setAttempt] = React.useState(0);
    React.useEffect(() => {
        if (!path || !newestAt || !inView || !visible) return;
        const mine = `${path}|${theirNewestAt}`;
        if (marked.current === mine) return;
        marked.current = mine;
        void apiPost(`${path}/read`, { readAt: newestAt }).catch(() => {
            // Said to nobody: the screen itself loaded.
            if (marked.current !== mine) return;
            marked.current = null;
            retry.current = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS);
        });
    }, [path, newestAt, theirNewestAt, inView, visible, attempt]);
    React.useEffect(() => () => clearTimeout(retry.current), []);
}

function onVisibility(changed: () => void): () => void {
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
}

function isVisible(): boolean {
    return !document.hidden;
}
