'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useTranslations } from 'next-intl';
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

export const deleteAllPastConversations = () => apiDelete(ENDPOINT);

/** The person's past conversations, newest first, and deleting one of them. */
export function usePastConversations(enabled: boolean) {
    const t = useTranslations('account.assistantConversations');
    const triggerUndoToast = useToastWithUndo();
    const toast = useToast();
    const { data, error, mutate } = useSWR(enabled ? ENDPOINT : null, (url: string) =>
        apiGet<{ conversations: PastConversation[] }>(url),
    );
    // Hidden while «Върни» can still be pressed. In the cache and not in this
    // component, so the row does not come back when the list is opened again.
    const { data: leaving = [], mutate: setLeaving } = useSWR<readonly string[]>(`${ENDPOINT}#leaving`, null);

    const remove = useCallback(
        (item: PastConversation, onDeleted?: (id: string) => void) => {
            const back = () =>
                setLeaving((ids = []) => ids.filter((id) => id !== item.id), { revalidate: false });
            void setLeaving((ids = []) => [...ids, item.id], { revalidate: false });
            triggerUndoToast({
                action: () =>
                    apiDelete(`${ENDPOINT}/${encodeURIComponent(item.id)}`).catch((failure: { status?: number }) => {
                        // Gone already is what was asked for.
                        if (failure.status !== 404) throw failure;
                    }),
                undoAction: () => void back(),
                onCommit: () => {
                    onDeleted?.(item.id);
                    void mutate().finally(back);
                },
                onError: () => {
                    void back();
                    toast.error(t('notDeleted'));
                },
                message: t('deleted'),
                undoMessage: t('undo'),
            });
        },
        [mutate, setLeaving, t, toast, triggerUndoToast],
    );

    return {
        items: data?.conversations.filter(({ id }) => !leaving.includes(id)),
        error: error as unknown,
        reload: mutate,
        remove,
    };
}
