'use client';

import * as React from 'react';

import { apiPost } from '@/lib/api-client';

/** `newest` for a page with no posts on it. */
export const EMPTY_FEED = new Date(0).toISOString();

/** How old an answer may be and still say what there is to read. */
const FRESH_MS = 5_000;

/**
 * Marks a channel read once its newest post is on the screen (#3857).
 *
 * `POST …/read` moves the position to NOW and never backwards, so this decides
 * only WHEN to ask: for a member, with the page looked at, and once per newest
 * post — a poll that brought nothing new asks nothing. A failed ask is
 * forgotten, so the next read of the feed tries again.
 *
 * Because it is NOW, only a FRESH answer read HERE will do: posts that came
 * since an older one would be marked before anybody saw them. A kept answer
 * waits for the new one, an old one is read again first, and a page that was
 * hidden waits for the read SWR makes when it is looked at.
 */
export function useMarkChannelRead({
    channelId,
    newest,
    inView,
    reading,
    refresh,
    onRead,
}: {
    channelId: string;
    /** When the newest post was written, `EMPTY_FEED`, or null for nothing to mark. */
    newest: string | null;
    /** Whether that post is on the screen. */
    inView: boolean;
    reading: boolean;
    refresh: () => void;
    onRead: () => void;
}): void {
    const marked = React.useRef<{ channelId: string; at: number } | null>(null);
    const answer = React.useRef<{ channelId: string; at: number | null } | null>(null);

    React.useEffect(() => {
        if (reading) {
            answer.current = { channelId, at: null };
            return;
        }
        if (answer.current?.channelId !== channelId) return;
        const answeredAt = (answer.current.at ??= Date.now());

        if (newest === null || !inView || document.hidden) return;
        const at = Date.parse(newest);
        const last = marked.current;
        if (last?.channelId === channelId && last.at >= at) return;
        if (Date.now() - answeredAt > FRESH_MS) {
            refresh();
            return;
        }

        const mine = { channelId, at };
        marked.current = mine;
        void (async () => {
            try {
                await apiPost(`/api/social/channels/${encodeURIComponent(channelId)}/read`, {});
                onRead();
            } catch {
                // Said to nobody: the count simply stays until it works.
                if (marked.current === mine) marked.current = null;
            }
        })();
    }, [channelId, newest, inView, reading, refresh, onRead]);
}
