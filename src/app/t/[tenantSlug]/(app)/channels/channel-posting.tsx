'use client';

/**
 * Posting to a channel: who may, how it is sent, and what a refusal says
 * (#3857).
 *
 * ONE implementation for the feed (a post or a question) and the post page (an
 * answer), for the reason `channel-post-safety` gives: these are rules, and a
 * second spelling is how one screen offers what the other withholds.
 *
 * ## The sentences are the server's
 *
 * Slow mode, a ban and too many mentions arrive already in the reader's
 * language (`errors.CHANNEL_*`), so they are shown as sent. Only what no server
 * sentence covers is worded here: no connection, no answer, too many requests.
 *
 * ## One press, one post
 *
 * A ref stops the second tap of a double tap, and the `Idempotency-Key` stays
 * the same while the same words are sent again, so a retry after a lost answer
 * returns the first post instead of writing a second.
 */
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import * as React from 'react';

import type { MessageBubbleProps } from '@/components/chat/message-bubble';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ErrorState } from '@/components/ui/error-state';
import { ApiClientError, apiPost, isOfflineError, parseApiError } from '@/lib/api-client';
import { refusalMessage } from '@/lib/errors/refusal-message';
import { useWriteKey } from '@/lib/hooks/use-write-key';

/** The directory read (`GET /api/social/channels`), as much of it as matters here. */
export interface ChannelDirectoryRead {
    data?: { channels: readonly { id: string; joined: boolean; banned: boolean }[] };
    error?: unknown;
    mutate: () => unknown;
}

/** The same read, with the closed channels this person is in. */
export interface ChannelDirectoryPage<Row> {
    channels: Row[];
    /** Absent from a server older than this page. */
    closed?: { id: string; key: string; nameBg: string; nameEn: string; banned: boolean }[];
}

export type PostingState = 'loading' | 'unknown' | 'closed' | 'banned' | 'join' | 'open';

/** May this person write in this channel? The directory leaves out a closed one. */
export function postingState(directory: ChannelDirectoryRead, channelId: string): PostingState {
    if (!directory.data) return directory.error ? 'unknown' : 'loading';
    const channel = directory.data.channels.find((c) => c.id === channelId);
    if (!channel) return 'closed';
    if (channel.banned) return 'banned';
    return channel.joined ? 'open' : 'join';
}

/** «Въпрос», then «Решено» once the person who asked says so. Nothing on a plain post. */
export function questionBadge(
    post: { kind: string; resolvedAt: string | null },
    t: (key: 'question' | 'solved') => string,
): MessageBubbleProps['badge'] {
    if (post.kind !== 'QUESTION') return null;
    return post.resolvedAt
        ? { label: t('solved'), variant: 'success' }
        : { label: t('question'), variant: 'info' };
}

/** What to say about a write that did not go through. */
export function useChannelRefusal(): (err: unknown) => string {
    const t = useTranslations('channels');
    const tChat = useTranslations('chat');
    const tMessage = useTranslations('messageFarm');
    return React.useCallback(
        (err) => {
            if (isOfflineError(err)) return tMessage('offline');
            const { status, code } = (err ?? {}) as { status?: unknown; code?: unknown };
            if (status === 429) return t('tooManyRequests');
            // The generic refusals carry English prose, not a sentence for a person.
            if (status === 401 || code === 'NOT_FOUND') return tChat('sendFailed');
            return refusalMessage(err) ?? tChat('sendFailed');
        },
        [t, tChat, tMessage],
    );
}

/** A photograph or a voice note to send with the words. */
interface Attachment {
    path: string;
    file: File;
    /** The length of a voice note. Null for a photograph. */
    voiceMs: number | null;
    fail: (sentence: string | null) => void;
}

/** One attachment with its caption: multipart, so not `apiPost`. */
async function postMedia(
    { path, file, voiceMs }: Attachment, payload: Record<string, unknown>, key: string,
): Promise<{ postId: string }> {
    const form = new FormData();
    form.set(voiceMs === null ? 'photo' : 'voice', file);
    if (voiceMs !== null) form.set('durationMs', String(voiceMs));
    for (const [name, value] of Object.entries(payload)) {
        // A list is one field per item, as the route reads it.
        if (Array.isArray(value)) value.forEach((item) => form.append(name, String(item)));
        else if (value) form.set(name, String(value));
    }
    const res = await fetch(path, { method: 'POST', headers: { 'Idempotency-Key': key }, body: form });
    if (!res.ok) {
        const { code, message } = await parseApiError(res);
        throw new ApiClientError(message ?? '', code, res.status);
    }
    return res.json();
}

/**
 * Send one post or answer. `send` answers false when the text must be kept.
 *
 * With an attachment it goes to the channel's media route instead, and a refusal
 * is the ATTACHMENT's (`fail`), so it goes away with what it is about.
 */
export function useChannelSend(path: string, onSent: (postId: string) => unknown) {
    const tChat = useTranslations('chat');
    const sentenceFor = useChannelRefusal();
    const writeKey = useWriteKey();
    // A ref as well: two taps in one frame both see the old state.
    const inFlight = React.useRef(false);
    const [pending, setPending] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const send = async (
        payload: { body: string; tenantSlug: string; [option: string]: unknown },
        media?: Attachment,
    ) => {
        if (inFlight.current) return false;
        inFlight.current = true;
        setPending(true);
        setError(null);
        media?.fail(null);
        try {
            let postId: string;
            try {
                if (media) {
                    const { name, size, lastModified } = media.file;
                    const key = writeKey.keyFor(media.path, { ...payload, name, size, lastModified });
                    ({ postId } = await postMedia(media, payload, key));
                } else {
                    ({ postId } = await apiPost<{ postId: string }>(path, payload, undefined, {
                        headers: { 'Idempotency-Key': writeKey.keyFor(path, payload) },
                    }));
                }
            } catch (err) {
                const tooMany = media && (err as { status?: unknown } | null)?.status === 429;
                (media ? media.fail : setError)(
                    tooMany ? tChat(media.voiceMs === null ? 'photoTooMany' : 'voiceTooMany') : sentenceFor(err),
                );
                return false;
            }
            writeKey.done();
            // It IS sent, so the box empties now: `onSent` re-reads the page by
            // itself, and neither a slow nor a failed read may hold the words.
            void (async () => onSent(postId))().catch(() => undefined);
            return true;
        } finally {
            inFlight.current = false;
            setPending(false);
        }
    };

    return { send, pending, error };
}

/** The tick above a composer («Това е въпрос», «Също изпрати в канала»), and why a send failed. */
export function ComposerOption({
    label,
    hint,
    checked,
    onChange,
    disabled,
    error,
}: {
    label: string;
    /** Said while it is ticked. */
    hint: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
    disabled: boolean;
    error: string | null;
}) {
    return (
        <div className="space-y-tight px-default">
            {error ? (
                <p role="alert" className="text-sm text-content-error">
                    {error}
                </p>
            ) : null}
            <label className="flex w-fit items-center gap-tight text-sm text-content-default pointer-coarse:min-h-11">
                <Checkbox
                    checked={checked}
                    onCheckedChange={(v) => onChange(v === true)}
                    disabled={disabled}
                />
                <span>{label}</span>
            </label>
            {checked ? <p className="text-xs text-content-muted">{hint}</p> : null}
        </div>
    );
}

/** In place of a composer that could only fail: why, and the way in where there is one. */
export function PostingNotice({
    state,
    channelId,
    directory,
}: {
    state: Exclude<PostingState, 'open'>;
    channelId: string;
    directory: ChannelDirectoryRead;
}) {
    const t = useTranslations('channels');
    const sentenceFor = useChannelRefusal();
    const [joining, setJoining] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    if (state === 'loading') return null;
    if (state === 'unknown') {
        return <ErrorState description={t('loadError')} onRetry={() => void directory.mutate()} />;
    }

    const join = async () => {
        setJoining(true);
        setError(null);
        try {
            await apiPost(`/api/social/channels/${encodeURIComponent(channelId)}/join`, {});
            await directory.mutate();
        } catch (err) {
            setError(sentenceFor(err));
        } finally {
            setJoining(false);
        }
    };

    return (
        <div className="shrink-0 space-y-tight pt-default text-sm text-content-muted">
            <p>{t(state === 'join' ? 'joinToPost' : state === 'banned' ? 'bannedHere' : 'closedHere')}</p>
            {state === 'banned' ? (
                <Link href="/dsa-contact" className="underline hover:text-content-emphasis">
                    {t('bannedAppeal')}
                </Link>
            ) : null}
            {state === 'join' ? (
                <Button variant="primary" loading={joining} onClick={() => void join()}>
                    {t('join')}
                </Button>
            ) : null}
            {error ? (
                <p role="alert" className="text-content-error">
                    {error}
                </p>
            ) : null}
        </div>
    );
}
