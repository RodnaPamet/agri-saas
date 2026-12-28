'use client';

/**
 * Naming people in a channel post (#3858): the «@» button beside the composer,
 * and «Отговорете на този човек» on the post page. Both write «@Име» into the
 * text, where the author can see and delete it.
 *
 * WHO is told is decided from the text at the moment of sending: a person is
 * mentioned only while their «@Име» still stands in it. So deleting the name
 * takes the mention back, and nobody is told about words that do not name them.
 * There is no person handle in this product, so the ids travel beside the text
 * and are never read out of it.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import type { MessageComposerHandle } from '@/components/chat/message-composer';
import { useAsyncSearch } from '@/components/ui/async-combobox';
import { Combobox } from '@/components/ui/combobox';
import { AtSign } from '@/components/ui/icons/nucleo';
import { IconAction } from '@/components/ui/icon-action';
import { apiGet } from '@/lib/api-client';
import { MENTION_QUERY_MIN_LENGTH } from '@/lib/channels/mention-limits';

/** The server's own cap (`CHANNEL_MENTION_MAX`). */
export const MENTIONS_PER_POST = 5;

export interface MentionPick {
    readonly userId: string;
    readonly name: string;
}

/**
 * The people whose «@Име» stands in `body`.
 *
 * One «@Име» for each pick, the longest names first: «@Иван» is the start of
 * «@Иван Петров», and must not count as him when only the longer one is left.
 * Nor does «@Иванка»: the name has to end where its word ends.
 */
function standing(body: string, picks: readonly MentionPick[]): MentionPick[] {
    let rest = body;
    return [...picks]
        .sort((a, b) => b.name.length - a.name.length)
        .filter(({ name }) => {
            const written = `@${name}`;
            let at = rest.indexOf(written);
            while (at >= 0 && /^[\p{L}\p{N}]/u.test(rest.slice(at + written.length))) {
                at = rest.indexOf(written, at + 1);
            }
            if (at < 0) return false;
            // A gap, so the text either side does not join into another name.
            rest = `${rest.slice(0, at)}\n${rest.slice(at + written.length)}`;
            return true;
        });
}

export function mentionedIn(body: string, picks: readonly MentionPick[]): string[] {
    return [...new Set(standing(body, picks).map((p) => p.userId))];
}

export function useMentions(channelId: string, disabled: boolean) {
    const t = useTranslations('channels');
    const composer = React.useRef<MessageComposerHandle>(null);
    const picks = React.useRef<MentionPick[]>([]);
    const [full, setFull] = React.useState(false);

    const mention = React.useCallback((pick: MentionPick) => {
        const box = composer.current;
        if (!box) return;
        const named = mentionedIn(box.text(), picks.current);
        if (named.length >= MENTIONS_PER_POST && !named.includes(pick.userId)) {
            setFull(true);
            return;
        }
        setFull(false);
        const text = box.insert(`@${pick.name}`);
        if (text === null) return;
        // The name just written is this person's. Somebody of the SAME name
        // whose own was deleted must not take it: two workers of one farm can
        // share the farm's name, and the wrong one would be told.
        const others = standing(text, [pick, ...picks.current]).filter((p) => p !== pick);
        picks.current = [...others, pick];
    }, []);

    /** What to send with `body`: nothing at all when nobody is named. */
    const mentionsFor = React.useCallback((body: string): { mentionUserIds?: string[] } => {
        const ids = mentionedIn(body, picks.current).slice(0, MENTIONS_PER_POST);
        return ids.length > 0 ? { mentionUserIds: ids } : {};
    }, []);

    /** It is sent: the next text starts with nobody named. */
    const clearMentions = React.useCallback(() => {
        picks.current = [];
        setFull(false);
    }, []);

    return {
        composer,
        mention,
        mentionsFor,
        clearMentions,
        button: (
            <MentionPicker
                channelId={channelId}
                disabled={disabled}
                onPick={mention}
                backToText={() => composer.current?.focus()}
            />
        ),
        notice: full ? (
            <p role="alert" className="px-default text-sm text-content-error">
                {t('mention.full')}
            </p>
        ) : null,
    };
}

/** Finds one person by name. It never shows the channel's member list. */
function MentionPicker({
    channelId,
    disabled,
    onPick,
    backToText,
}: {
    channelId: string;
    disabled: boolean;
    onPick: (pick: MentionPick) => void;
    backToText: () => void;
}) {
    const t = useTranslations('channels');
    const [failed, setFailed] = React.useState(false);
    const picked = React.useRef(false);
    const { query, setQuery, options, isLoading } = useAsyncSearch<MentionPick>(
        async (typed, signal) => {
            setFailed(false);
            const q = typed.trim();
            if (q.length < MENTION_QUERY_MIN_LENGTH) return [];
            try {
                const { people } = await apiGet<{ people: { userId: string; displayName: string }[] }>(
                    `/api/social/channels/${encodeURIComponent(channelId)}/mentionable?q=${encodeURIComponent(q)}`,
                    undefined,
                    { signal },
                );
                return people.map((p) => ({
                    value: p.userId,
                    label: p.displayName,
                    meta: { userId: p.userId, name: p.displayName },
                }));
            } catch (err) {
                if (!signal.aborted) setFailed(true);
                throw err;
            }
        },
        300,
        undefined,
    );

    const short = query.trim().length < MENTION_QUERY_MIN_LENGTH;
    return (
        <Combobox<false, MentionPick>
            selected={null}
            setSelected={(option) => {
                if (!option?.meta) return;
                picked.current = true;
                onPick(option.meta);
            }}
            // After a pick the person goes on writing. Closed without one, the
            // focus goes back to the button, as from any picker.
            onCloseAutoFocus={(event) => {
                if (!picked.current) return;
                picked.current = false;
                event.preventDefault();
                backToText();
            }}
            options={short ? [] : options}
            loading={!short && isLoading}
            shouldFilter={false}
            onSearchChange={setQuery}
            searchPlaceholder={t('mention.search')}
            emptyState={
                <span className="px-default py-tight text-center">
                    {t(short ? 'mention.hint' : failed ? 'mention.failed' : 'mention.none')}
                </span>
            }
            disabled={disabled}
            trigger={
                <IconAction
                    icon={<AtSign />}
                    label={t('mention.open')}
                    variant="ghost"
                    disabled={disabled}
                />
            }
        />
    );
}
