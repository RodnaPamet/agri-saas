'use client';

import { useCallback, useRef } from 'react';
import useSWR from 'swr';
import { useTranslations } from 'next-intl';
import { DOUBLE_CLICK_MS } from '@/components/assistant/double-click';
import { forgetConversations, setDeleting, useDeleting } from '@/components/assistant/kept-conversations';
import type { PastTurn } from '@/components/assistant/turns';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { apiDelete, apiGet } from '@/lib/api-client';

/** Person-scoped: a farm's address would leave out the other farms' ones. */
const ENDPOINT = '/api/account/assistant-conversations';

/** The farm a conversation was had in: only there can it be continued. */
interface ConversationFarm {
    readonly slug: string;
    readonly name: string;
}

export interface PastConversation {
    readonly id: string;
    readonly startedAt: string;
    readonly lastTurnAt: string;
    readonly turns: number;
    /** The person's own first question; null when none was kept. */
    readonly opening: string | null;
    readonly farm: ConversationFarm;
}

export interface PastConversationDetail {
    readonly id: string;
    /** Oldest first. */
    readonly items: readonly PastTurn[];
    /** The oldest turns were left out. */
    readonly truncated: boolean;
    readonly farm: ConversationFarm;
}

export const readPastConversation = (id: string) =>
    apiGet<PastConversationDetail>(`${ENDPOINT}/${encodeURIComponent(id)}`);

/** A question can be 2000 characters long; the toast has room for its first words. */
const shortened = (opening: string) => {
    const letters = [...opening];
    return letters.length > 60 ? `${letters.slice(0, 60).join('').trimEnd()}…` : opening;
};

/** The person's past conversations, newest first, and deleting them. */
export function usePastConversations(enabled: boolean) {
    const t = useTranslations('account.assistantConversations');
    const triggerUndoToast = useToastWithUndo();
    const toast = useToast();
    const { data, error, mutate } = useSWR(enabled ? ENDPOINT : null, (url: string) =>
        apiGet<{ conversations: PastConversation[] }>(url),
    );
    const deleting = useDeleting();
    const removedAt = useRef(0);

    /** Whether it was taken: the next row's button moves under a double click. */
    const remove = useCallback(
        (item: PastConversation): boolean => {
            if (Date.now() - removedAt.current < DOUBLE_CLICK_MS) return false;
            removedAt.current = Date.now();
            setDeleting(item.id, true);
            triggerUndoToast({
                action: () =>
                    apiDelete(`${ENDPOINT}/${encodeURIComponent(item.id)}`).catch((failure: { status?: number }) => {
                        // Gone already is what was asked for.
                        if (failure.status !== 404) throw failure;
                    }),
                undoAction: () => setDeleting(item.id, false),
                onCommit: () => {
                    forgetConversations(item.id);
                    void mutate();
                },
                onError: () => {
                    setDeleting(item.id, false);
                    toast.error(t('notDeleted'));
                },
                message: item.opening === null ? t('deleted') : t('deletedNamed', { opening: shortened(item.opening) }),
                undoMessage: t('undo'),
            });
            return true;
        },
        [mutate, t, toast, triggerUndoToast],
    );
    /** Every one of them, also those the list has no room for. */
    const removeAll = useCallback(async () => {
        await apiDelete(ENDPOINT);
        forgetConversations();
        void mutate({ conversations: [] });
    }, [mutate]);

    return {
        items: data?.conversations.filter(({ id }) => !deleting.has(id)),
        error: error as unknown,
        reload: mutate,
        remove,
        removeAll,
    };
}
