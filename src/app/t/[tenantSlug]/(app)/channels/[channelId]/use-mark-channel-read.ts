'use client';

import * as React from 'react';

import { apiPost } from '@/lib/api-client';

/**
 * Marks a channel read once its newest page is on the screen (#3857).
 *
 * `POST …/read` moves the position to NOW and never backwards, so this decides
 * only WHEN to ask: for a member, with the page looked at, and once per newest
 * post — a poll that brought nothing new asks nothing. A failed ask is
 * forgotten, so the next read of the feed tries again.
 *
 * Only after a read made HERE has come back: a kept answer is on the screen at
 * once, and posts that came since it would be marked before anybody saw them.
 *
 * `newestAt` is the newest post on show, or null for nothing to mark.
 */
export function useMarkChannelRead(
    channelId: string,
    newestAt: string | null,
    reading: boolean,
    onRead: () => void,
): void {
    const marked = React.useRef<{ channelId: string; at: number } | null>(null);
    const asked = React.useRef<string | null>(null);

    React.useEffect(() => {
        if (reading) asked.current = channelId;
        if (reading || newestAt === null || asked.current !== channelId) return;
        const at = Date.parse(newestAt);

        const mark = async () => {
            if (document.hidden) return;
            const last = marked.current;
            if (last?.channelId === channelId && last.at >= at) return;
            const mine = { channelId, at };
            marked.current = mine;
            try {
                await apiPost(`/api/social/channels/${encodeURIComponent(channelId)}/read`, {});
                onRead();
            } catch {
                // Said to nobody: the count simply stays until it works.
                if (marked.current === mine) marked.current = null;
            }
        };

        void mark();
        const onVisibility = () => void mark();
        document.addEventListener('visibilitychange', onVisibility);
        return () => document.removeEventListener('visibilitychange', onVisibility);
    }, [channelId, newestAt, reading, onRead]);
}
