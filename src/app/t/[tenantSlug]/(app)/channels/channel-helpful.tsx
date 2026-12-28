'use client';

/**
 * «Полезно» on a channel post, for the feed and the post page (#3858).
 *
 * The press shows at once and is taken back if the server refuses. What was
 * pressed here is laid over the post as it was READ, and dropped as soon as a
 * later read differs: from then on the server knows better.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { apiDelete, apiPut } from '@/lib/api-client';

import { useChannelRefusal } from './channel-posting';

export interface HelpfulPost {
    id: string;
    authorUserId: string;
    deleted: boolean;
    helpful?: { count: number; mine: boolean };
}

interface Pressed {
    count: number;
    mine: boolean;
    /** The post's own values when it was pressed. */
    over: string;
}

const NONE = { count: 0, mine: false };
const asRead = (p: HelpfulPost) => JSON.stringify(p.helpful ?? NONE);

export function useHelpful({
    posts,
    myUserId,
    canPress,
}: {
    posts: readonly HelpfulPost[];
    myUserId: string;
    /** Whether the reader may write in this channel. */
    canPress: boolean;
}) {
    const t = useTranslations('channels');
    const sentenceFor = useChannelRefusal();
    const [pressed, setPressed] = React.useState<ReadonlyMap<string, Pressed>>(new Map());
    const [error, setError] = React.useState<string | null>(null);

    const now = React.useCallback((p: HelpfulPost) => {
        const mine = pressed.get(p.id);
        return mine && mine.over === asRead(p) ? mine : p.helpful ?? NONE;
    }, [pressed]);

    const helpfulFor = React.useCallback((p: HelpfulPost) => {
        const { count, mine } = now(p);
        // Taking your own back stays possible after leaving, as on the server.
        const pressable = p.authorUserId !== myUserId && (canPress || mine);
        // Nobody yet, and not for this reader to be the first: nothing to say.
        if (p.deleted || (count === 0 && !pressable)) return null;
        return { mine, pressable, label: count > 0 ? t('helpfulCount', { count }) : t('helpful') };
    }, [now, canPress, myUserId, t]);

    // A ref: the timeline keeps the first function it was given.
    const latest = React.useRef({ posts, now });
    React.useEffect(() => {
        latest.current = { posts, now };
    });
    const busy = React.useRef(new Set<string>());

    const toggle = React.useCallback(async (id: string) => {
        const post = latest.current.posts.find((p) => p.id === id);
        if (!post || busy.current.has(id)) return;
        busy.current.add(id);
        const before = latest.current.now(post);
        const over = asRead(post);
        const show = (next: { count: number; mine: boolean }) =>
            setPressed((prev) => new Map(prev).set(id, { count: next.count, mine: next.mine, over }));
        setError(null);
        show({ count: before.count + (before.mine ? -1 : 1), mine: !before.mine });
        try {
            const path = `/api/social/channel-posts/${encodeURIComponent(id)}/helpful`;
            if (before.mine) await apiDelete(path);
            else show(await apiPut<{ count: number; mine: boolean }>(path, {}));
        } catch (err) {
            show(before);
            setError(sentenceFor(err));
        } finally {
            busy.current.delete(id);
        }
    }, [sentenceFor]);
    const onToggleHelpful = React.useCallback((id: string) => void toggle(id), [toggle]);

    return {
        helpfulFor,
        onToggleHelpful,
        notice: error ? (
            <p role="alert" className="shrink-0 px-default text-sm text-content-error">{error}</p>
        ) : null,
    };
}
