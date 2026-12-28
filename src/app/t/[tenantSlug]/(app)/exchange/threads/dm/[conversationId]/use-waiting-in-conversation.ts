'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import type { MessageBubbleProps } from '@/components/chat/message-bubble';
import { useToastWithUndo } from '@/components/ui/hooks';
import {
    discardWaiting,
    forgetShown,
    openWaiting,
    retryWaiting,
    setDiscarding,
    subscribeWaiting,
    waitingMessages,
    waitingMessagesOnServer,
    type WaitingMessage,
} from '@/lib/messaging/waiting-messages';

type Delivery = NonNullable<MessageBubbleProps['delivery']>;

export interface WaitingRow {
    readonly message: WaitingMessage;
    readonly delivery: Delivery;
}

/**
 * The messages of one conversation the server does not have yet, with what to
 * say under each and what the person can do about it (#4079).
 */
export function useWaitingInConversation({ userId, conversationId, shown, exceptKey, onSent }: {
    readonly userId: string;
    readonly conversationId: string;
    /** The messages the server has given us, so one that arrived is shown once. */
    readonly shown: readonly { readonly id: string }[] | undefined;
    readonly exceptKey: string | null;
    readonly onSent: () => void;
}): readonly WaitingRow[] {
    const t = useTranslations('chat');
    const tExchange = useTranslations('exchange.messaging');
    const undoToast = useToastWithUndo();
    const all = React.useSyncExternalStore(subscribeWaiting, waitingMessages, waitingMessagesOnServer);

    // The newest `onSent`, so a new one on every render does not reopen the conversation.
    const sent = React.useRef(onSent);
    React.useEffect(() => {
        sent.current = onSent;
    });
    React.useEffect(
        () => openWaiting(userId, conversationId, () => sent.current()),
        [userId, conversationId],
    );

    const shownIds = React.useMemo(() => new Set(shown?.map((m) => m.id)), [shown]);
    React.useEffect(() => forgetShown(shownIds), [shownIds]);

    const say = (m: WaitingMessage): string => {
        if (m.state === 'sending') return t('photoSending');
        if (m.state === 'sent') return t('waitingSent');
        if (m.state === 'waiting') return t(m.mayHaveArrived ? 'waitingChecking' : 'waitingForSignal');
        switch (m.refusal?.kind) {
            case 'unclear': return t('waitingUnclear');
            case 'behind': return t('waitingBehind');
            case 'tooMany': return `${t('waitingNotSent')} ${t('waitingTooMany')}`;
            default: return [t('waitingNotSent'), m.refusal?.message].filter(Boolean).join(' ');
        }
    };

    const discard = (key: string) => {
        setDiscarding(key, true);
        undoToast({
            message: t('waitingDiscarded'),
            undoMessage: tExchange('undo'),
            action: async () => discardWaiting(key),
            undoAction: () => setDiscarding(key, false),
        });
    };

    return all
        .filter((m) => m.conversationId === conversationId
            && m.userId === userId
            && m.key !== exceptKey
            && !m.discarding
            && !(m.messageId && shownIds.has(m.messageId)))
        .map((message) => ({
            message,
            delivery: {
                label: say(message),
                failed: message.state === 'failed',
                actions: message.state === 'sending' || message.state === 'sent'
                    ? []
                    : [
                        { label: t('waitingRetry'), onClick: () => retryWaiting(message.key) },
                        { label: t('deleteMessage'), onClick: () => discard(message.key) },
                    ],
            },
        }));
}
